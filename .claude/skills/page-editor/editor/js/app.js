// Editor shell: top bar, undo/redo, save, images, Claude requests, publish, server events.
import { loadModel, serializeClean, snapshot, restore, byId, ID_ATTR } from './model.js';
import { getBlocks, blockOf, protectedIds, protectedInside, imageDir, altClass, markerClass } from './detect.js';
import { opDelete, opDuplicate, opMove, opToggleBg, opSetImage, opSetHTML, opRemoveImage, imageRemovalTarget } from './ops.js';
import { createView } from './view.js';

const TOKEN = new URLSearchParams(location.search).get('t') || '';
const $ = (id) => document.getElementById(id);
const stripIds = (html) => html.replace(/\sdata-pe="[^"]*"/g, '');

async function api(route, body) {
  const init = body === undefined
    ? { headers: { 'x-pe-token': TOKEN } }
    : { method: 'POST', headers: { 'x-pe-token': TOKEN, 'content-type': 'application/json' }, body: JSON.stringify(body) };
  const res = await fetch('/__pe/' + route, init);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || String(res.status)), { status: res.status, data });
  return data;
}

// ---------- state ----------
let doc = null;          // the clean model
let savedHTML = '';      // serializeClean() of what is on disk
let info = {};           // /__pe/source metadata
let opLog = [];          // what changed since the last save, for the commit message
let textStart = null;    // { snap, html } when a text edit began
let reloadWanted = false; // the file changed while the user was busy (dialog open / typing)
let reloadTimer = null;
let queue = [];          // recent Claude requests, newest first
let prevOpen = null;     // open requests at the last render, to notice "all done"
let pendingImage = null;
const undoStack = [];
const redoStack = [];

const view = createView($('stage'), {
  model: () => doc,
  onAction,
  onTextStart,
  onTextCommit,
  onTextEnd,
  onImage,
  onKey: (k) => ({ save, undo, redo })[k]?.(),
  onNotice: (msg) => toast(msg),
  onRendered: () => { renders++; refreshStatus(); },
  onPickChange: (on) => $('pickBtn').setAttribute('aria-pressed', String(on)),
  onTourTouch: (id, n) => tourTouch(id, n),
});

let renders = 0;
const isDirty = () => !!doc && serializeClean(doc) !== savedHTML;

function refreshStatus() {
  const dirty = isDirty();
  const status = $('status');
  status.classList.toggle('dirty', dirty);
  status.textContent = dirty
    ? (opLog.length ? `${opLog.length} שינויים לא שמורים` : 'שינויים לא שמורים')
    : (savedOnce ? 'נשמר ✓' : 'אין שינויים');
  $('undoBtn').disabled = !undoStack.length;
  $('redoBtn').disabled = !redoStack.length;
}
let savedOnce = false;

// ---------- toasts ----------
function toast(msg, { action, error, ms = 3800 } = {}) {
  const t = document.createElement('div');
  t.className = 'toast' + (error ? ' error' : '');
  t.append(msg);
  if (action) {
    const b = document.createElement('button');
    b.textContent = action.label;
    b.onclick = () => { action.fn(); t.remove(); };
    t.append(b);
  }
  $('toasts').append(t);
  setTimeout(() => t.remove(), ms);
}

// ---------- undo / redo ----------
function pushUndo(snap, label) {
  undoStack.push({ snap, label });
  if (undoStack.length > 100) undoStack.shift();
  redoStack.length = 0;
}

function mutate(label, fn) {
  const snap = snapshot(doc);
  const result = fn();
  if (!result) return result;
  pushUndo(snap, label);
  opLog.push(label);
  view.render({ keepScroll: true });
  refreshStatus();
  return result;
}

function undo() {
  view.finishEdit();
  const entry = undoStack.pop();
  if (!entry) return;
  redoStack.push({ snap: snapshot(doc), label: entry.label });
  restore(doc, entry.snap);
  opLog.pop();
  view.render({ keepScroll: true });
  refreshStatus();
  toast(`בוטל: ${entry.label}`);
}

function redo() {
  view.finishEdit();
  const entry = redoStack.pop();
  if (!entry) return;
  undoStack.push({ snap: snapshot(doc), label: entry.label });
  restore(doc, entry.snap);
  opLog.push(entry.label);
  view.render({ keepScroll: true });
  refreshStatus();
}

// ---------- block / item actions ----------
function onAction(act, id) {
  const el = byId(doc, id);
  if (!el) return;
  const kind = getBlocks(doc).includes(el) ? 'בלוק' : 'פריט';
  if (act === 'dup') { if (mutate(`שכפול ${kind}`, () => opDuplicate(doc, id))) toast(`ה${kind} שוכפל. העותק מופיע מיד אחריו.`); }
  else if (act === 'up' || act === 'down') { if (!mutate(`הזזת ${kind}`, () => opMove(doc, id, act === 'up' ? -1 : 1))) toast(`ה${kind} כבר ${act === 'up' ? 'ראשון' : 'אחרון'}`); }
  else if (act === 'bg') mutate('החלפת רקע', () => opToggleBg(doc, id, altClass(doc)));
  else if (act === 'del') {
    const prot = protectedInside(el, protectedIds(doc));
    if (prot.length && !confirm(`ב${kind} הזה יש חלק שהכפתורים או הסקריפט של הדף צריכים (${prot.join(', ')}).\nמחיקה עלולה לשבור את הדף: כפתורים שלא יעבדו, טופס שלא נשלח.\n\nלמחוק בכל זאת?`)) return;
    if (mutate(`מחיקת ${kind}`, () => opDelete(doc, id))) toast(`ה${kind} נמחק`, { action: { label: 'בטל', fn: undo } });
  }
  else if (act === 'del-img') {
    const prot = protectedInside(imageRemovalTarget(el), protectedIds(doc));
    if (prot.length && !confirm(`בתמונה הזו יש חלק שהדף צריך (${prot.join(', ')}). להסיר בכל זאת?`)) return;
    if (mutate('הסרת תמונה', () => opRemoveImage(doc, id))) toast('התמונה הוסרה', { action: { label: 'בטל', fn: undo } });
  }
  else if (act === 'ask') openAsk('edit', id);
  else if (act === 'ask-area') openAsk('area', id);
  else if (act === 'insert') openAsk('insert', id);
}

// ---------- text ----------
function onTextStart() { textStart = { snap: snapshot(doc) }; }

let statusTimer = 0;
function onTextCommit(id, html) {
  opSetHTML(doc, id, html);
  clearTimeout(statusTimer);
  statusTimer = setTimeout(refreshStatus, 150);
}

function onTextEnd(id, startHTML) {
  const el = byId(doc, id);
  if (!el || !textStart) return;
  const changed = stripIds(el.innerHTML) !== stripIds(startHTML);
  if (changed) {
    pushUndo(textStart.snap, 'עריכת טקסט');
    opLog.push(`טקסט: ${el.textContent.trim().replace(/\s+/g, ' ').slice(0, 30)}`);
    // A new marker span needs the page's own script to light it up: re-render.
    const mk = markerClass(doc);
    const count = (s) => (mk ? (s.match(new RegExp(`class="${mk}"`, 'g')) || []).length : 0);
    if (count(el.innerHTML) !== count(startHTML)) view.render({ keepScroll: true });
  }
  textStart = null;
  refreshStatus();
  setTimeout(flushReload, 0);
}

// ---------- images ----------
function onImage(id, renderedWidth, file) {
  if (file) return processImage(id, renderedWidth, file);
  pendingImage = { id, renderedWidth };
  $('fileInput').value = '';
  $('fileInput').click();
}

$('fileInput').addEventListener('change', () => {
  const file = $('fileInput').files[0];
  if (file && pendingImage) processImage(pendingImage.id, pendingImage.renderedWidth, file);
  pendingImage = null;
});

async function processImage(id, renderedWidth, file) {
  const el = byId(doc, id);
  if (!el) return;
  if (!file.type.startsWith('image/')) return toast('זה לא קובץ תמונה', { error: true });
  toast('מכין את התמונה…', { ms: 1800 });
  try {
    const isVideo = el.tagName === 'VIDEO';
    const bmp = await createImageBitmap(file);
    const currentW = Number(el.getAttribute('width')) || 0;
    const targetW = Math.min(2000, Math.max(currentW, Math.round(renderedWidth * 2), 480));
    const scale = Math.min(1, targetW / bmp.width);
    const w = Math.max(1, Math.round(bmp.width * scale));
    const h = Math.max(1, Math.round(bmp.height * scale));
    const canvas = document.createElement('canvas');
    canvas.width = w; canvas.height = h;
    canvas.getContext('2d').drawImage(bmp, 0, 0, w, h);
    const blob = await new Promise((r) => canvas.toBlob(r, 'image/webp', 0.85));
    if (!blob || blob.type !== 'image/webp') throw new Error('הדפדפן לא הצליח להמיר ל-WebP');
    const bytes = new Uint8Array(await blob.arrayBuffer());
    let bin = '';
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    const { path } = await api('upload', { name: file.name, dir: imageDir(doc), dataBase64: btoa(bin) });
    // Keep the displayed width the page was designed for; fix the height to the new proportions.
    const attrW = isVideo ? 0 : (currentW || w);
    const attrH = isVideo ? 0 : Math.round(attrW * h / w);
    mutate(isVideo ? 'החלפת תמונת פתיחה' : 'החלפת תמונה', () => opSetImage(doc, id, path, attrW, attrH));
    toast(`התמונה הוחלפה ✓ (${Math.round(blob.size / 1024)}KB)`);
  } catch (e) {
    toast('החלפת התמונה נכשלה: ' + e.message, { error: true });
  }
}

// ---------- save ----------
function summarize(log) {
  if (!log.length) return 'עריכה';
  return log.slice(0, 4).join(' · ') + (log.length > 4 ? ` (+${log.length - 4})` : '');
}

async function save() {
  view.finishEdit();
  if (!isDirty()) { toast('אין שינויים לשמור'); return true; }
  const html = serializeClean(doc);
  try {
    const r = await api('save', { html, summary: summarize(opLog) });
    savedHTML = html;
    savedOnce = true;
    opLog = [];
    refreshStatus();
    toast(r.commit ? `נשמר ✓  נקודת שחזור ${r.commit}` : 'נשמר ✓');
    return true;
  } catch (e) {
    toast('השמירה נכשלה: ' + e.message, { error: true });
    return false;
  }
}

// ---------- showing what changed ----------
const cleanOuter = (el) => stripIds(el.outerHTML);

// The first element that differs between two versions: the innermost changed one, or a newly inserted one.
function firstDiff(oldEl, newEl) {
  const a = [...oldEl.children];
  const b = [...newEl.children];
  for (let i = 0; i < b.length; i++) {
    if (i < a.length && cleanOuter(a[i]) === cleanOuter(b[i])) continue;
    if (i < a.length && a.length === b.length && a[i].tagName === b[i].tagName && b[i].children.length) {
      return firstDiff(a[i], b[i]) || b[i];
    }
    return b[i];
  }
  return a.length > b.length ? newEl : null;
}

// The innermost element whose text contains `text` (for ?focus links).
function findByText(text) {
  const hits = [...doc.body.querySelectorAll('*')].filter((e) => !['SCRIPT', 'STYLE'].includes(e.tagName) && e.textContent.includes(text));
  return hits.length ? hits[hits.length - 1] : null;
}

// ---------- load / reload ----------
async function load({ keepScroll = false, showChange = false } = {}) {
  const before = doc;
  info = await api('source');
  doc = loadModel(info.html);
  savedHTML = serializeClean(doc);
  undoStack.length = 0;
  redoStack.length = 0;
  opLog = [];
  $('fileName').textContent = info.file;
  document.title = `עריכה: ${info.file}`;
  $('publishBtn').textContent = info.vercel ? 'פרסם' : 'בקש מ-Claude לפרסם';
  $('banner').hidden = true;
  await view.render({ keepScroll });
  refreshStatus();
  if (showChange && before) {
    const changed = firstDiff(before.body, doc.body);
    if (changed && changed !== doc.body) view.flash(changed.getAttribute(ID_ATTR));
  }
}

// ---------- Claude requests ----------
let askContext = null;

function snippetOf(el) {
  if (!el) return '';
  const text = el.textContent.trim().replace(/\s+/g, ' ');
  if (text) return text.slice(0, 80);
  const img = el.matches('img') ? el : el.querySelector('img');
  return img ? `תמונה: ${img.getAttribute('alt') || img.getAttribute('src')}` : el.tagName.toLowerCase();
}

// What the request is about: a whole block, a smaller area inside one, or the page.
const scopeOf = (el) => (!el ? 'page' : getBlocks(doc).includes(el) ? 'block' : 'area');

function openAsk(kind, id, preset = '') {
  view.finishEdit();
  const el = id ? byId(doc, id) : null;
  askContext = { kind, id, payload: requestPayload(kind, el) };
  const scope = scopeOf(el);
  $('askTitle').textContent = kind === 'insert' ? 'בלוק חדש: בקשה מ-Claude' : 'בקשה או הערה ל-Claude';
  $('askCtx').textContent = !el ? 'על הדף כולו'
    : kind === 'insert' ? `הבלוק החדש ייכנס אחרי הבלוק שמתחיל ב: "${snippetOf(el)}"`
    : scope === 'block' ? `על הבלוק שמתחיל ב: "${snippetOf(el)}"` : `על האזור המסומן: "${snippetOf(el)}"`;
  $('askText').placeholder = kind === 'insert'
    ? 'למשל: תוסיף כאן בלוק של 3 עדויות קצרות, באותו עיצוב כמו הבלוק של חן'
    : 'מה לשנות כאן? למשל: הכותרת ארוכה מדי, תקצר ותחדד. או: התמונה קטנה, תגדיל אותה במובייל';
  $('askText').value = preset;
  $('askDlg').showModal();
  $('askText').focus();
}

$('askDlg').addEventListener('close', () => {
  const text = $('askText').value.trim();
  const ctx = askContext;
  askContext = null;
  if (view.isPicking()) view.setPicking(false);
  if ($('askDlg').returnValue === 'send' && text && ctx) sendRequest(ctx.payload, text);
  else flushReload();
});

// Everything Claude needs to find the target, taken from the model as it is now.
function requestPayload(kind, el) {
  const clean = (node) => {
    if (!node) return '';
    const clone = node.cloneNode(true);
    for (const n of [clone, ...clone.querySelectorAll('*')]) n.removeAttribute(ID_ATTR);
    return clone.outerHTML;
  };
  const blocks = getBlocks(doc);
  const block = el ? blockOf(el, new Set(blocks)) : null;
  const scope = kind === 'insert' ? 'block' : scopeOf(el);
  return {
    kind: kind === 'insert' ? 'insert' : 'edit', scope,
    blockIndex: block ? blocks.indexOf(block) : null,
    blockHTML: clean(block),
    targetHTML: scope === 'area' ? clean(el) : '',
    snippet: snippetOf(el),
  };
}

// Requests never lock the editor: they join a queue, and the user keeps editing and sending.
async function sendRequest(payload, text) {
  if (isDirty() && !(await save())) return flushReload();
  try {
    const r = await api('request', { ...payload, text });
    queue.unshift({ id: r.id, status: 'pending', text, snippet: payload.snippet, note: '' });
    renderQueue(true);
    toast('נשלח ל-Claude ✓ אפשר לשלוח עוד בקשות בינתיים');
  } catch (e) {
    toast('הבקשה לא נשלחה: ' + e.message, { error: true });
  }
  flushReload();
}

// ---------- 🎙️ voice tour ----------
// The user talks about the page and touches what they talk about. Every touch is a numbered pin;
// the speech between touch N and touch N+1 belongs to touch N. Claude gets each pin with its words,
// plus the full transcript with [📍N] markers in the order things happened.
const getSR = () => window.SpeechRecognition || window.webkitSpeechRecognition;
const tour = { on: false, pending: false, touches: [], pieces: [], rec: null, cur: null };
const GRACE = 1800; // a touch up to 1.8s after a sentence starts still owns that sentence ("הכותרת הזאת" + touch)
const words = (t) => t.trim().split(/\s+/).filter(Boolean);

function tourStart() {
  if (!getSR()) return toast('הסיור הקולי עובד רק בכרום', { error: true });
  view.finishEdit();
  if (view.isPicking()) view.setPicking(false);
  if (!tour.pending) { tour.touches = []; tour.pieces = []; view.clearPins(); }
  tour.on = true; tour.pending = true;
  view.setTouring(true);
  $('tourBtn').setAttribute('aria-pressed', 'true');
  $('tourBtn').textContent = '⏹ סיום הסיור';
  $('tourBar').hidden = false;
  $('pickBtn').disabled = true;
  tourUi();
  recStart();
}

function recStart() {
  const SR = getSR();
  const rec = new SR();
  rec.lang = 'he-IL'; rec.continuous = true; rec.interimResults = true;
  const seen = []; // per result index: { t0, cuts: [{ at: wordCount, touch }] }
  rec.onresult = (e) => {
    let interim = '';
    for (let i = e.resultIndex; i < e.results.length; i++) {
      const r = e.results[i], text = r[0].transcript;
      seen[i] = seen[i] || { t0: Date.now(), cuts: [] };
      if (r.isFinal && !seen[i].done) {
        seen[i].done = true;
        tourFinal(text, seen[i]);
      } else if (!r.isFinal) interim += text;
    }
    tour.cur = { interim, seen, idx: e.results.length - 1 };
    tourUi(interim);
  };
  rec.onerror = (e) => {
    if (e.error === 'not-allowed') { alert('צריך לאשר לכרום גישה למיקרופון (בסמל המנעול ליד הכתובת).'); tourStop(); }
  };
  // Chrome ends a continuous session after a while or a long silence: keep going while the tour is on.
  rec.onend = () => { if (tour.rec === rec) { tour.rec = null; if (tour.on) recStart(); else tourReview(); } };
  tour.rec = rec;
  try { rec.start(); } catch {}
}

// A finished sentence: split it at the touches made while it was being spoken.
function tourFinal(text, info) {
  const w = words(text);
  const cuts = info.cuts.filter((c) => c.at > 0 && c.at < w.length);
  let from = 0, t = info.t0, touch = null;
  // The words before the first touch in this sentence: "הכותרת הזאת" + touch → they belong to that touch.
  // If the touch came long after the sentence started, they belong to whatever was touched before it.
  if (cuts.length) {
    const prev = tour.touches.filter((x) => x.t <= info.t0).at(-1);
    touch = cuts[0].t - info.t0 <= GRACE ? cuts[0].touch : prev ? prev.n : 0; // 0 = general note
  }
  const push = (to) => { const piece = w.slice(from, to).join(' '); if (piece) tour.pieces.push({ t, text: piece, touch }); };
  for (const c of cuts) { push(c.at); from = c.at; t = c.t; touch = c.touch; }
  // a touch at the very start of the sentence (at 0) simply owns it
  const lead = info.cuts.find((c) => c.at === 0);
  if (lead && !cuts.length) touch = lead.touch;
  push(w.length);
}

function tourTouch(id, n) {
  const el = byId(doc, id);
  if (!el) return;
  const now = Date.now();
  tour.touches.push({ n, id, t: now, payload: requestPayload('edit', el) });
  // mark where in the sentence being spoken right now the touch happened
  const cur = tour.cur;
  const info = cur?.seen?.[cur.idx];
  if (info && !info.done) info.cuts.push({ at: words(cur.interim).length, touch: n, t: now });
  tourUi();
}

function tourUi(interim) {
  const n = tour.touches.length;
  $('tourCount').textContent = n === 1 ? 'נגיעה אחת' : `${n} נגיעות`;
  const last = interim || tour.pieces.at(-1)?.text;
  if (last) $('tourLive').textContent = last;
}

function tourStop() {
  tour.on = false;
  view.setTouring(false);
  $('tourBtn').setAttribute('aria-pressed', 'false');
  $('tourBtn').textContent = '🎙️ סיור קולי';
  $('tourBar').hidden = true;
  $('pickBtn').disabled = false;
  if (tour.rec) { $('tourLive').textContent = '...'; tour.rec.stop(); setTimeout(() => { if (tour.rec) { tour.rec.abort(); tour.rec = null; tourReview(); } }, 2500); }
  else tourReview();
}

// Who owns each piece of speech: its own touch if it was cut there, else the last touch
// made before it started (or within GRACE after), else it is a general note.
function tourAssign() {
  const said = new Map(tour.touches.map((t) => [t.n, []]));
  const general = [];
  for (const p of tour.pieces) {
    let owner = p.touch;
    if (owner == null) {
      const before = tour.touches.filter((t) => t.t <= p.t + GRACE);
      owner = before.length ? before.at(-1).n : null;
    }
    (owner != null && said.has(owner) ? said.get(owner) : general).push(p.text);
  }
  return { said, general: general.join(' ') };
}

function tourTimeline() {
  const ev = [
    ...tour.pieces.map((p) => ({ t: p.t, s: p.text })),
    ...tour.touches.map((t) => ({ t: t.t - 1, s: `[📍${t.n}: "${t.payload.snippet.slice(0, 40)}"]` })),
  ].sort((a, b) => a.t - b.t);
  return ev.map((e) => e.s).join(' ');
}

function tourReview() {
  if (!tour.touches.length && !tour.pieces.length) { tour.pending = false; view.clearPins(); toast('לא נקלט כלום בסיור'); return flushReload(); }
  const { said, general } = tourAssign();
  const list = $('tourList');
  list.textContent = '';
  for (const t of tour.touches) {
    const li = document.createElement('li');
    li.dataset.n = t.n;
    li.innerHTML = '<div class="head"><span class="num"></span><span class="snip"></span><button type="button" class="x" title="מחק את הנקודה">✕</button></div><textarea rows="2"></textarea>';
    li.querySelector('.num').textContent = t.n;
    li.querySelector('.snip').textContent = t.payload.snippet || '(אזור בדף)';
    li.querySelector('textarea').value = said.get(t.n).join(' ');
    li.querySelector('textarea').placeholder = 'לא נאמר כלום על הנקודה הזו. אפשר לכתוב כאן, או למחוק אותה';
    li.querySelector('.x').addEventListener('click', () => li.remove());
    li.querySelector('.head').addEventListener('click', (e) => { if (!e.target.closest('.x')) view.flash(t.id, 2500); });
    list.append(li);
  }
  $('tourGeneral').value = general;
  $('tourDlg').showModal();
}

$('tourDlg').addEventListener('close', async () => {
  const act = $('tourDlg').returnValue;
  if (act === 'more') return tourStart();
  if (act === 'send') await tourSend();
  tour.pending = false; tour.touches = []; tour.pieces = [];
  view.clearPins();
  flushReload();
});

async function tourSend() {
  const items = [...$('tourList').children].map((li) => {
    const t = tour.touches.find((x) => String(x.n) === li.dataset.n);
    return { n: t.n, ...t.payload, said: li.querySelector('textarea').value.trim() };
  });
  const general = $('tourGeneral').value.trim();
  if (!items.some((i) => i.said) && !general) return toast('אין מה לשלוח: לא נאמר כלום על אף נקודה', { error: true });
  const text = [
    '🎙️ סיור קולי על הדף. המשתמשת דיברה על הדף ונגעה בנקודות. לכל נקודה: מה נאמר עליה.',
    general && `הערה כללית: ${general}`,
    ...items.map((i) => `📍${i.n} ("${i.snippet.slice(0, 60)}"): ${i.said || '(נגע בלי לומר כלום, ראה בתמלול)'}`),
  ].filter(Boolean).join('\n');
  const w = $('stage').classList.contains('mobile') ? 'mobile' : 'desktop';
  await sendRequest({ kind: 'edit', scope: 'page', blockIndex: null, blockHTML: '', targetHTML: '', snippet: `סיור קולי · ${items.length} נקודות`,
    walkthrough: items, transcript: tourTimeline(), viewport: w }, text);
}

$('tourBtn').addEventListener('click', () => (tour.on ? tourStop() : tourStart()));
$('tourStop').addEventListener('click', () => tourStop());

// ---------- request queue panel ----------
const STATUS = { pending: ['⏳', 'בתור'], working: ['🔧', 'Claude עובד'], done: ['✓', 'בוצע'] };
async function refreshQueue() {
  try { queue = (await api('requests')).requests || []; } catch { return; }
  renderQueue();
}
function renderQueue(open = false) {
  const box = $('queue');
  const recent = queue.filter((r) => r.status !== 'done' || Date.now() - Date.parse(r.createdAt || 0) < 6 * 3600e3 || !r.createdAt);
  box.hidden = !recent.length;
  const openCount = recent.filter((r) => r.status !== 'done').length;
  $('queueCount').textContent = openCount ? `${openCount} פתוחות` : 'הכל בוצע ✓';
  box.classList.toggle('all-done', !openCount);
  // Claude just finished the last open request: say it loud, so the user knows they can send the next round.
  if (prevOpen && !openCount) $('doneBar').hidden = false;
  if (openCount) $('doneBar').hidden = true;
  prevOpen = openCount;
  if (open) box.open = true;
  const list = $('queueList');
  list.innerHTML = '';
  for (const r of recent.slice(0, 15)) {
    const li = document.createElement('li');
    li.className = 'q-' + r.status;
    const [icon, label] = STATUS[r.status] || ['•', r.status];
    const head = document.createElement('div');
    head.className = 'q-head';
    head.textContent = `${icon} ${label}`;
    if (r.status === 'pending') {
      const x = document.createElement('button');
      x.type = 'button'; x.className = 'q-x'; x.textContent = 'בטל'; x.title = 'ביטול הבקשה';
      x.addEventListener('click', async () => { await api('cancel/' + r.id, {}).catch(() => {}); refreshQueue(); });
      head.append(x);
    }
    const t = document.createElement('div');
    t.className = 'q-text'; t.textContent = r.text;
    li.append(head, t);
    if (r.status === 'done' && r.note) { const n = document.createElement('div'); n.className = 'q-note'; n.textContent = 'Claude: ' + r.note; li.append(n); }
    if (r.status === 'done' && r.snippet) li.addEventListener('dblclick', () => { const el = findByText(r.snippet); if (el) view.flash(el.getAttribute(ID_ATTR), 4000); });
    list.append(li);
  }
}

// ---------- reloading after Claude's changes ----------
// Several requests can finish close together; one reload covers them. Never reload under the user's hands.
const busy = () => $('askDlg').open || view.isEditing() || tour.on || tour.pending || $('tourDlg').open;
function scheduleReload() {
  clearTimeout(reloadTimer);
  reloadTimer = setTimeout(() => { reloadWanted = true; flushReload(); }, 350);
}
function flushReload() {
  if (!reloadWanted || busy()) return;
  if (isDirty()) { $('banner').hidden = false; reloadWanted = false; return; }
  reloadWanted = false;
  load({ keepScroll: true, showChange: true }).catch(() => {});
}

// ---------- publish ----------
function setActions(buttons) {
  const box = $('pubActions');
  box.innerHTML = '';
  for (const [label, fn, primary] of buttons) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'btn' + (primary ? ' primary' : '');
    b.textContent = label;
    b.onclick = fn;
    box.append(b);
  }
}

function openPublish() {
  view.finishEdit();
  if (!info.vercel) return openAsk('edit', null, 'תפרסם את הדף לאוויר');
  $('pubTarget').textContent = info.vercel.url
    ? `הדף יעלה לכתובת ${info.vercel.url}. השינויים שלך יישלחו לאתר, וזה לוקח כדקה.`
    : 'השינויים שלך יישלחו לאתר, וזה לוקח כדקה.';
  $('pubLog').hidden = true;
  $('pubLog').textContent = '';
  $('pubResult').innerHTML = '';
  setActions([['פרסם עכשיו', () => startPublish(false), true], ['ביטול', () => $('pubDlg').close()]]);
  $('pubDlg').showModal();
}

async function startPublish(force) {
  if (isDirty() && !(await save())) return;
  $('pubLog').hidden = false;
  $('pubLog').textContent = '';
  $('pubResult').innerHTML = '<span>מפרסם… זה לוקח כדקה.</span>';
  setActions([]);
  try { await api('publish', { force }); }
  catch (e) { $('pubResult').innerHTML = ''; $('pubResult').append(`הפרסום לא התחיל: ${e.message}`); setActions([['סגור', () => $('pubDlg').close()]]); }
}

function onPublishDone(r) {
  const out = $('pubResult');
  out.innerHTML = '';
  if (r.ok) {
    out.innerHTML = '<span class="ok">פורסם ✓</span> ';
    const a = document.createElement('a');
    if (r.url) { a.href = r.url; a.target = '_blank'; a.rel = 'noopener'; a.textContent = r.url; out.append(a); }
    if (r.mode === 'git') out.append(document.createElement('br'), 'השינויים נשלחו. האתר יתעדכן תוך דקה בערך.');
    if (r.pushWarning) out.append(document.createElement('br'), `שים לב: הדחיפה לגיט נכשלה (${r.pushWarning}).`);
    setActions([['סגור', () => $('pubDlg').close(), true]]);
  } else if (r.stage === 'qa') {
    out.innerHTML = '<span class="fail">בדיקת האיכות מצאה בעיות, ולכן הדף עוד לא פורסם:</span>';
    const ul = document.createElement('ul');
    for (const f of r.findings || []) { const li = document.createElement('li'); li.textContent = f; ul.append(li); }
    out.append(ul);
    setActions([
      ['בקש מ-Claude לתקן', () => { $('pubDlg').close(); sendRequest('edit', null, `בדיקת האיכות לפני פרסום מצאה:\n${(r.findings || []).join('\n')}\nתתקן בבקשה, בלי לשנות את המסר.`); }, true],
      ['פרסם בכל זאת', () => startPublish(true)],
      ['סגור', () => $('pubDlg').close()],
    ]);
  } else if (r.stage === 'account') {
    out.innerHTML = '<span class="fail">הפרסום נעצר.</span> ';
    out.append(`ה-Vercel במחשב מחובר לחשבון "${r.account || 'לא מחובר'}" ולא לחשבון הנכון. כתוב ל-Claude בצ'אט: "תחבר את Vercel לחשבון הייעוץ".`);
    setActions([['סגור', () => $('pubDlg').close(), true]]);
  } else {
    out.innerHTML = '<span class="fail">הפרסום נכשל.</span> ';
    out.append(r.message || '');
    setActions([['סגור', () => $('pubDlg').close(), true]]);
  }
}

// ---------- server events ----------
function connectEvents() {
  const es = new EventSource('/__pe/events?t=' + encodeURIComponent(TOKEN));
  let downNoticed = false;
  es.onopen = () => { if (downNoticed) toast('החיבור לשרת חזר ✓'); downNoticed = false; };
  es.onerror = () => { if (!downNoticed) toast('החיבור לשרת העורך נותק. אם סגרת את הצ\'אט, בקש מ-Claude לפתוח שוב את העורך.', { error: true, ms: 8000 }); downNoticed = true; };
  es.onopen = ((prev) => () => { prev(); refreshQueue(); })(es.onopen);
  es.addEventListener('file-changed', scheduleReload);
  for (const ev of ['request-queued', 'request-started', 'request-cancelled']) es.addEventListener(ev, refreshQueue);
  es.addEventListener('request-done', (e) => {
    const d = JSON.parse(e.data || '{}');
    toast(d.note ? `Claude: ${d.note}` : 'Claude סיים בקשה ✓. המקום שהשתנה מסומן בירוק', { ms: 7000 });
    refreshQueue();
    scheduleReload();
  });
  es.addEventListener('publish-log', (e) => {
    const { line } = JSON.parse(e.data || '{}');
    const log = $('pubLog');
    log.textContent += line + '\n';
    log.scrollTop = log.scrollHeight;
  });
  es.addEventListener('publish-done', (e) => onPublishDone(JSON.parse(e.data || '{}')));
}

// ---------- top bar & keys ----------
$('undoBtn').addEventListener('click', undo);
$('redoBtn').addEventListener('click', redo);
$('saveBtn').addEventListener('click', save);
$('publishBtn').addEventListener('click', openPublish);
$('helpBtn').addEventListener('click', () => $('helpDlg').showModal());
$('pickBtn').addEventListener('click', () => view.setPicking(!view.isPicking()));
$('bannerReload').addEventListener('click', () => load({ keepScroll: true }));
$('bannerKeep').addEventListener('click', () => { $('banner').hidden = true; });
$('doneBarClose').addEventListener('click', () => { $('doneBar').hidden = true; });

function setWidth(mode) {
  $('stage').classList.toggle('mobile', mode === 'mobile');
  for (const b of document.querySelectorAll('[data-width]')) b.setAttribute('aria-pressed', String(b.dataset.width === mode));
  try { localStorage.setItem('pe-width', mode); } catch {}
  view.redraw();
}
for (const b of document.querySelectorAll('[data-width]')) b.addEventListener('click', () => setWidth(b.dataset.width));

document.addEventListener('keydown', (e) => {
  const mod = e.ctrlKey || e.metaKey;
  if (!mod || e.target.closest('dialog')) return;
  if (e.code === 'KeyS') { e.preventDefault(); save(); }
  else if (e.code === 'KeyZ' && !e.shiftKey) { e.preventDefault(); undo(); }
  else if (e.code === 'KeyY' || (e.code === 'KeyZ' && e.shiftKey)) { e.preventDefault(); redo(); }
});

window.addEventListener('beforeunload', (e) => {
  view.finishEdit();
  if (isDirty()) { e.preventDefault(); e.returnValue = ''; }
});

// ---------- boot ----------
try { const w = localStorage.getItem('pe-width'); if (w) setWidth(w); } catch {}
if (!TOKEN) {
  document.body.innerHTML = '<p style="padding:30px">חסרה סיסמת גישה בכתובת. בקש מ-Claude לפתוח שוב את העורך.</p>';
} else {
  load().then(() => {
    connectEvents();
    refreshQueue();
    // ?focus=<text> opens the editor on a specific spot (Claude uses it to show a change).
    const focus = new URLSearchParams(location.search).get('focus');
    const target = focus && findByText(focus);
    if (target) setTimeout(() => view.flash(target.getAttribute(ID_ATTR), 6000), 300);
    if (info.pending) toast(`יש ${info.pending} בקשות שממתינות ל-Claude`);
    try { if (!localStorage.getItem('pe-help-seen')) { $('helpDlg').showModal(); localStorage.setItem('pe-help-seen', '1'); } } catch {}
  }).catch((e) => toast('טעינת הדף נכשלה: ' + e.message, { error: true, ms: 10000 }));
}

// Test hook.
window.__pe = { tour, tourTouch, tourFinal, tourAssign, tourTimeline, doc: () => doc, save, undo, redo, isDirty, view, renders: () => renders, flashed: () => view.flashed() };
