// Structure detection on the clean model. Works from page structure, never from fixed class names.
export const BLOCK_TAGS = new Set(['DIV', 'SECTION', 'P', 'UL', 'OL', 'LI', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6',
  'FIGURE', 'TABLE', 'DETAILS', 'BLOCKQUOTE', 'HEADER', 'FOOTER', 'ARTICLE', 'ASIDE', 'FORM', 'IMG', 'VIDEO',
  'MAIN', 'NAV', 'PICTURE', 'IFRAME', 'SVG', 'CANVAS', 'DL', 'PRE', 'HR', 'FIELDSET', 'AUDIO', 'SELECT', 'TEXTAREA', 'INPUT']);
const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'LINK', 'META', 'BASE']);
// Tags whose whole content is copy, even when the text sits inside a single inline child.
const TEXTY_TAGS = new Set(['P', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'LI', 'BLOCKQUOTE', 'FIGCAPTION', 'LABEL',
  'DT', 'DD', 'TD', 'TH', 'SUMMARY', 'BUTTON', 'A', 'SPAN', 'SMALL', 'STRONG', 'EM', 'B', 'I', 'CITE', 'Q']);

const isEl = (n) => n && n.nodeType === 1;
const hasDirectText = (el) => [...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim());
const hasBlockChild = (el) => [...el.children].some((c) => BLOCK_TAGS.has(c.tagName));

export function isTextEl(el) {
  if (!isEl(el) || SKIP_TAGS.has(el.tagName) || el.tagName === 'BODY' || hasBlockChild(el)) return false;
  return hasDirectText(el) || (TEXTY_TAGS.has(el.tagName) && el.textContent.trim() !== '');
}

// The element to open for editing when `target` is clicked: the outermost text element around it.
export function textTargetFor(target) {
  let el = target;
  while (isEl(el) && !isTextEl(el)) el = el.parentElement;
  if (!isTextEl(el)) return null;
  while (isTextEl(el.parentElement)) el = el.parentElement;
  return el;
}

// Blocks: children of <main> plus body-level siblings of <main> (header/footer outside it).
export function getBlocks(doc) {
  const main = doc.querySelector('main');
  const out = [];
  for (const child of doc.body.children) {
    if (SKIP_TAGS.has(child.tagName)) continue;
    if (child === main) out.push(...[...main.children].filter((c) => !SKIP_TAGS.has(c.tagName)));
    else out.push(child);
  }
  return out;
}

export const signature = (el) => el.tagName + '.' + [...el.classList].sort().join('.');

// The nearest repeated element (FAQ entry, card, li, paragraph) between `el` and its block.
export function itemFor(el, blockSet) {
  for (let cur = el; isEl(cur) && cur.parentElement; cur = cur.parentElement) {
    if (blockSet.has(cur)) return null;
    if (!BLOCK_TAGS.has(cur.tagName)) continue;
    const sig = signature(cur);
    if ([...cur.parentElement.children].filter((c) => signature(c) === sig).length >= 2) return cur;
  }
  return null;
}

export function blockOf(el, blockSet) {
  for (let cur = el; isEl(cur); cur = cur.parentElement) if (blockSet.has(cur)) return cur;
  return null;
}

// The highlight style the page already uses inside headings (e.g. span.mark, span.mk).
export function markerClass(doc) {
  const counts = new Map();
  for (const el of doc.querySelectorAll('h1 :is(span,mark,em)[class], h2 :is(span,mark,em)[class], h3 :is(span,mark,em)[class]')) {
    for (const c of el.classList) counts.set(c, (counts.get(c) || 0) + 1);
  }
  let best = null;
  for (const [c, n] of counts) if (!best || n > counts.get(best)) best = c;
  return best;
}

// A class marking the alternate background: contains "alt", on some blocks but not all.
export function altClass(doc) {
  const blocks = getBlocks(doc);
  const counts = new Map();
  for (const b of blocks) for (const c of b.classList) if (/alt/i.test(c)) counts.set(c, (counts.get(c) || 0) + 1);
  let best = null;
  for (const [c, n] of counts) if (n < blocks.length && (!best || n > counts.get(best))) best = c;
  return best;
}

// Ids that links or the page's scripts depend on. Deleting them can break the page.
export function protectedIds(doc) {
  const ids = new Set();
  for (const a of doc.querySelectorAll('[href^="#"]')) { const id = a.getAttribute('href').slice(1); if (id) ids.add(id); }
  for (const l of doc.querySelectorAll('label[for]')) ids.add(l.getAttribute('for'));
  for (const s of doc.querySelectorAll('script:not([src])')) {
    for (const m of s.textContent.matchAll(/getElementById\(\s*['"]([^'"]+)['"]\s*\)/g)) ids.add(m[1]);
    for (const m of s.textContent.matchAll(/['"]#([A-Za-z][\w-]*)/g)) ids.add(m[1]);
  }
  return ids;
}

// Protected ids inside `el` (including itself), for the delete warning.
export function protectedInside(el, ids) {
  return [el, ...el.querySelectorAll('[id]')].map((n) => n.id).filter((id) => id && ids.has(id));
}

// The folder most of the page's images live in; uploads go there.
export function imageDir(doc) {
  const counts = new Map();
  for (const img of doc.querySelectorAll('img[src]')) {
    const src = img.getAttribute('src');
    if (/^(https?:|data:|\/\/)/.test(src)) continue;
    const dir = src.includes('/') ? src.slice(0, src.lastIndexOf('/')) : '.';
    counts.set(dir, (counts.get(dir) || 0) + 1);
  }
  let best = 'assets/web';
  for (const [d, n] of counts) if (n > (counts.get(best) || 0)) best = d;
  return best;
}
