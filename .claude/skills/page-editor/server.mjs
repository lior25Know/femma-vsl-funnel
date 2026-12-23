#!/usr/bin/env node
// page-editor server: serves a single-file HTML page with a visual editor on 127.0.0.1.
// Usage: node server.mjs <page.html> [--port N] [--no-open]
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { sha1, stateDirFor, backup, logEvent, newRequest, readRequest, setRequestStatus, pendingRequests, listRequests } from './lib/state.mjs';
import { isRepo, commit, hasOrigin } from './lib/git.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const EDITOR_DIR = path.join(HERE, 'editor');

export function loadConfig() {
  const cfg = JSON.parse(fs.readFileSync(path.join(HERE, 'config.json'), 'utf8'));
  const expand = (p) => p.replace(/^~(?=[\\/])/, os.homedir()).replace(/%TEMP%/gi, os.tmpdir());
  cfg.qaDir = expand(cfg.qaDir);
  cfg.qaScript = expand(cfg.qaScript);
  return cfg;
}

// ---------- args ----------
const args = process.argv.slice(2);
const fileArg = args.find((a) => !a.startsWith('--') && args[args.indexOf(a) - 1] !== '--port');
const portArg = args.includes('--port') ? Number(args[args.indexOf('--port') + 1]) : null;
const noOpen = args.includes('--no-open');
if (!fileArg || !/\.html?$/i.test(fileArg) || !fs.existsSync(fileArg)) {
  console.error('PE_ERROR usage: node server.mjs <existing page.html> [--port N] [--no-open]');
  process.exit(1);
}

const config = loadConfig();
const FILE = path.resolve(fileArg);
const ROOT = path.dirname(FILE);
const TOKEN = crypto.randomBytes(16).toString('hex');
const STATE = stateDirFor(FILE);
let port = portArg || config.portBase;
let ORIGIN = '';
let knownHash = sha1(fs.readFileSync(FILE));
const pendingUploads = new Set();
const sseClients = new Set();

// ---------- helpers ----------
const MIME = {
  '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif',
  '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.avif': 'image/avif', '.mp4': 'video/mp4', '.webm': 'video/webm',
  '.vtt': 'text/vtt; charset=utf-8', '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.otf': 'font/otf',
  '.txt': 'text/plain; charset=utf-8', '.pdf': 'application/pdf',
};

function send(res, status, body, type = 'application/json; charset=utf-8') {
  const data = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body);
  res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
  res.end(data);
}

// Resolves a URL path inside `root`; null for traversal or any dot-segment (.git, .env, .vercel).
function safeResolve(root, urlPath) {
  let rel;
  try { rel = decodeURIComponent(urlPath); } catch { return null; }
  const segments = rel.split(/[\\/]+/).filter(Boolean);
  if (segments.some((s) => s.startsWith('.'))) return null;
  const abs = path.resolve(root, ...segments);
  return abs === root || abs.startsWith(root + path.sep) ? abs : null;
}

function serveFile(req, res, abs) {
  let stat;
  try { stat = fs.statSync(abs); } catch { return send(res, 404, 'not found', 'text/plain'); }
  if (!stat.isFile()) return send(res, 404, 'not found', 'text/plain');
  const type = MIME[path.extname(abs).toLowerCase()] || 'application/octet-stream';
  const range = req.headers.range && /bytes=(\d*)-(\d*)/.exec(req.headers.range);
  if (range) { // videos need byte ranges to seek
    const start = range[1] ? Number(range[1]) : 0;
    const end = range[2] ? Math.min(Number(range[2]), stat.size - 1) : stat.size - 1;
    if (start > end || start >= stat.size) { res.writeHead(416, { 'content-range': `bytes */${stat.size}` }); return res.end(); }
    res.writeHead(206, { 'content-type': type, 'content-range': `bytes ${start}-${end}/${stat.size}`, 'accept-ranges': 'bytes', 'content-length': end - start + 1, 'cache-control': 'no-store' });
    return fs.createReadStream(abs, { start, end }).pipe(res);
  }
  res.writeHead(200, { 'content-type': type, 'content-length': stat.size, 'accept-ranges': 'bytes', 'cache-control': 'no-store' });
  fs.createReadStream(abs).pipe(res);
}

function readBody(req, limit = 25 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    req.on('data', (c) => { size += c.length; if (size > limit) { reject(new Error('too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); } catch { reject(new Error('bad json')); } });
    req.on('error', reject);
  });
}

const tokenOk = (given) => typeof given === 'string' && given.length === TOKEN.length
  && crypto.timingSafeEqual(Buffer.from(given), Buffer.from(TOKEN));

function broadcast(event, data = {}) {
  const msg = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of sseClients) res.write(msg);
}

function vercelInfo() {
  // Publishing is off in this copy: the editor shows "ask Claude to publish" instead of a direct publish button.
  return null;
}

const relPosix = (abs) => path.relative(ROOT, abs).split(path.sep).join('/');

function writePage(html) {
  const original = fs.readFileSync(FILE, 'utf8');
  const out = original.includes('\r\n') ? html.replace(/\r?\n/g, '\r\n') : html; // keep the file's line endings
  fs.writeFileSync(FILE, out);
  knownHash = sha1(fs.readFileSync(FILE));
}

// ---------- API ----------
async function api(req, res, route, url) {
  const isPost = req.method === 'POST';
  const given = req.headers['x-pe-token'] || (route === 'events' ? url.searchParams.get('t') : null);
  if (!tokenOk(given)) return send(res, 403, { error: 'token' });
  if (isPost && req.headers.origin !== ORIGIN) return send(res, 403, { error: 'origin' });

  if (route === 'source' && req.method === 'GET') {
    const html = fs.readFileSync(FILE, 'utf8');
    knownHash = sha1(fs.readFileSync(FILE));
    return send(res, 200, {
      html, file: path.basename(FILE), isRepo: isRepo(ROOT), vercel: vercelInfo(),
      pending: pendingRequests(STATE).length,
    });
  }

  if (route === 'requests' && req.method === 'GET') {
    return send(res, 200, { requests: listRequests(STATE) });
  }

  if (route === 'events' && req.method === 'GET') {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
    res.write(': connected\n\n');
    sseClients.add(res);
    const ping = setInterval(() => res.write(': ping\n\n'), 25000);
    req.on('close', () => { clearInterval(ping); sseClients.delete(res); });
    return;
  }

  if (!isPost) return send(res, 405, { error: 'method' });
  let body;
  try { body = await readBody(req); } catch (e) { return send(res, 400, { error: e.message }); }

  if (route === 'save') {
    const html = body.html;
    if (typeof html !== 'string' || !/^\s*<!doctype html/i.test(html) || !/<html[\s>]/i.test(html) || html.length > 5e6) {
      return send(res, 400, { error: 'not an html document' });
    }
    backup(STATE, FILE, config.maxBackups);
    writePage(html);
    const summary = String(body.summary || 'עריכה').replace(/\s+/g, ' ').slice(0, 120);
    const files = [relPosix(FILE), ...pendingUploads];
    const hash = commit(ROOT, files, `page-editor: ${summary}`);
    if (hash) pendingUploads.clear();
    logEvent(STATE, `PE_SAVED ${hash || '-'} ${summary}`);
    return send(res, 200, { ok: true, commit: hash });
  }

  if (route === 'upload') {
    const dirAbs = safeResolve(ROOT, String(body.dir || 'assets/web'));
    if (!dirAbs) return send(res, 400, { error: 'bad dir' });
    const data = Buffer.from(String(body.dataBase64 || ''), 'base64');
    const isWebp = data.length > 12 && data.toString('ascii', 0, 4) === 'RIFF' && data.toString('ascii', 8, 12) === 'WEBP';
    if (!isWebp || data.length > 15e6) return send(res, 400, { error: 'webp only' });
    const stem = String(body.name || '').replace(/\.[^.]*$/, '').normalize('NFKD')
      .replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').toLowerCase().slice(0, 60) || `img-${Date.now()}`;
    fs.mkdirSync(dirAbs, { recursive: true });
    let abs = path.join(dirAbs, stem + '.webp');
    for (let n = 2; fs.existsSync(abs); n++) abs = path.join(dirAbs, `${stem}-${n}.webp`);
    fs.writeFileSync(abs, data);
    pendingUploads.add(relPosix(abs));
    return send(res, 200, { ok: true, path: relPosix(abs) });
  }

  if (route === 'request') {
    const payload = {
      kind: body.kind === 'insert' ? 'insert' : 'edit',
      scope: ['block', 'area', 'page'].includes(body.scope) ? body.scope : (Number.isInteger(body.blockIndex) ? 'block' : 'page'),
      targetHTML: String(body.targetHTML || '').slice(0, 200000),
      text: String(body.text || '').slice(0, 4000),
      blockIndex: Number.isInteger(body.blockIndex) ? body.blockIndex : null,
      blockHTML: String(body.blockHTML || '').slice(0, 200000),
      snippet: String(body.snippet || '').slice(0, 200),
      page: FILE,
    };
    // 🎙️ voice tour: every touch on the page with the words spoken about it, plus the raw timeline.
    if (Array.isArray(body.walkthrough)) {
      payload.text = String(body.text || '').slice(0, 30000);
      payload.walkthrough = body.walkthrough.slice(0, 80).map((w, i) => ({
        n: Number.isInteger(w?.n) ? w.n : i + 1,
        blockIndex: Number.isInteger(w?.blockIndex) ? w.blockIndex : null,
        snippet: String(w?.snippet || '').slice(0, 200),
        targetHTML: String(w?.targetHTML || '').slice(0, 30000),
        blockHTML: String(w?.blockHTML || '').slice(0, 80000),
        said: String(w?.said || '').slice(0, 4000),
      }));
      payload.transcript = String(body.transcript || '').slice(0, 30000);
      payload.viewport = String(body.viewport || '').slice(0, 20);
    }
    if (!payload.text.trim()) return send(res, 400, { error: 'empty request' });
    const { id, file } = newRequest(STATE, payload);
    logEvent(STATE, `PE_REQUEST ${id} ${file}`);
    broadcast('request-queued', { id });
    return send(res, 200, { ok: true, id });
  }

  const m = /^(done|cancel|start)\/([^/]+)$/.exec(route);
  if (m) {
    const status = { done: 'done', cancel: 'cancelled', start: 'working' }[m[1]];
    const extra = m[1] === 'start' ? {} : { note: String(body.note || '').slice(0, 2000) };
    const record = setRequestStatus(STATE, m[2], status, extra);
    if (!record) return send(res, 404, { error: 'no such request' });
    broadcast(m[1] === 'done' ? 'request-done' : m[1] === 'start' ? 'request-started' : 'request-cancelled', { id: record.id, note: record.note || '' });
    logEvent(STATE, `PE_REQUEST_${m[1].toUpperCase()} ${record.id}`);
    return send(res, 200, { ok: true });
  }

  if (route === 'publish') {
    // Direct publishing is off in this copy: the publish button sends a request to Claude instead.
    return send(res, 403, { ok: false, message: 'publishing is done through Claude, with explicit approval' });
  }

  return send(res, 404, { error: 'unknown route' });
}

// ---------- server ----------
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  const p = req.url.split('?')[0]; // raw path, so encoded traversal still reaches safeResolve
  try {
    if (p === '/' && req.method === 'GET') return serveFile(req, res, path.join(EDITOR_DIR, 'editor.html'));
    if (p.startsWith('/__pe/editor/')) {
      const abs = safeResolve(EDITOR_DIR, p.slice('/__pe/editor/'.length));
      return abs ? serveFile(req, res, abs) : send(res, 404, 'not found', 'text/plain');
    }
    if (p.startsWith('/__pe/')) return await api(req, res, p.slice('/__pe/'.length), url);
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'method', 'text/plain');
    const abs = safeResolve(ROOT, p);
    return abs ? serveFile(req, res, abs) : send(res, 404, 'not found', 'text/plain');
  } catch (e) {
    logEvent(STATE, `PE_ERROR ${e.message}`);
    if (!res.headersSent) send(res, 500, { error: 'server error' });
  }
});

// External edits (Claude, VS Code) reach the editor through SSE.
fs.watchFile(FILE, { interval: 400 }, () => {
  let hash;
  try { hash = sha1(fs.readFileSync(FILE)); } catch { return; }
  if (hash !== knownHash) { knownHash = hash; broadcast('file-changed', {}); }
});

function openBrowser(url) {
  const cmd = process.platform === 'win32' ? ['cmd', ['/c', 'start', '""', url]]
    : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
  spawn(cmd[0], cmd[1], { detached: true, stdio: 'ignore' }).unref();
}

function listen(attempt = 0) {
  server.once('error', (e) => {
    if (e.code === 'EADDRINUSE' && !portArg && attempt < 20) { port++; listen(attempt + 1); }
    else { console.error('PE_ERROR ' + e.message); process.exit(1); }
  });
  server.listen(port, '127.0.0.1', () => {
    ORIGIN = `http://127.0.0.1:${port}`;
    const url = `${ORIGIN}/?t=${TOKEN}`;
    fs.writeFileSync(path.join(STATE, 'server.json'), JSON.stringify({ url, origin: ORIGIN, token: TOKEN, port, pid: process.pid, file: FILE }, null, 2));
    logEvent(STATE, `PE_READY ${url} ${TOKEN} ${STATE}`);
    if (!noOpen) openBrowser(url);
  });
}

function shutdown() {
  try { fs.rmSync(path.join(STATE, 'server.json'), { force: true }); logEvent(STATE, 'PE_STOP'); } catch {}
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

listen();
