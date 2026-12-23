// Per-page state that lives outside the page folder: backups, Claude request queue, event log.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';

export const sha1 = (data) => crypto.createHash('sha1').update(data).digest('hex');

export function stateDirFor(file) {
  const key = sha1(path.resolve(file).toLowerCase()).slice(0, 10);
  const dir = path.join(os.tmpdir(), 'page-editor', key);
  fs.mkdirSync(path.join(dir, 'backups'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'requests'), { recursive: true });
  return dir;
}

export function backup(stateDir, file, max = 30) {
  if (!fs.existsSync(file)) return null;
  const dir = path.join(stateDir, 'backups');
  const dest = path.join(dir, new Date().toISOString().replace(/[:.]/g, '-') + '.html');
  fs.copyFileSync(file, dest);
  const all = fs.readdirSync(dir).sort();
  for (const old of all.slice(0, Math.max(0, all.length - max))) fs.rmSync(path.join(dir, old));
  return dest;
}

// One line per event; Claude's Monitor tails this file.
export function logEvent(stateDir, line) {
  fs.appendFileSync(path.join(stateDir, 'events.log'), line + '\n');
  process.stdout.write(line + '\n');
}

const validId = (id) => /^[a-z0-9]{6,32}$/.test(id);
const requestPath = (stateDir, id) => path.join(stateDir, 'requests', id + '.json');

export function newRequest(stateDir, payload) {
  const id = Date.now().toString(36) + crypto.randomBytes(3).toString('hex');
  const file = requestPath(stateDir, id);
  const record = { id, status: 'pending', createdAt: new Date().toISOString(), ...payload };
  fs.writeFileSync(file, JSON.stringify(record, null, 2));
  return { id, file };
}

export function readRequest(stateDir, id) {
  if (!validId(id)) return null;
  const file = requestPath(stateDir, id);
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
}

export function setRequestStatus(stateDir, id, status, extra = {}) {
  const record = readRequest(stateDir, id);
  if (!record) return null;
  Object.assign(record, extra, { status, updatedAt: new Date().toISOString() });
  fs.writeFileSync(requestPath(stateDir, id), JSON.stringify(record, null, 2));
  return record;
}

export function pendingRequests(stateDir) {
  const dir = path.join(stateDir, 'requests');
  return fs.readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .map((f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')))
    .filter((r) => r.status === 'pending');
}

// Recent requests for the editor's queue panel (newest first, cancelled ones left out).
export function listRequests(stateDir, limit = 30) {
  const dir = path.join(stateDir, 'requests');
  return fs.readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .map((f) => { try { return JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); } catch { return null; } })
    .filter((r) => r && r.status !== 'cancelled')
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
    .slice(0, limit)
    .map((r) => ({ id: r.id, status: r.status, kind: r.kind, text: String(r.text || '').slice(0, 140), snippet: r.snippet, note: r.note || '', createdAt: r.createdAt }));
}
