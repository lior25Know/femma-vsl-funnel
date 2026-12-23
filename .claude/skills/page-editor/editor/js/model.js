// The clean model: the page parsed from disk, never touched by the page's own scripts.
// Every element under <body> carries a data-pe id that links it to its twin in the view.
export const ID_ATTR = 'data-pe';
let counter = 0; // monotonic across loads and undo, so ids never collide

export function loadModel(html) {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const m = /^\s*(<!doctype[^>]*>)/i.exec(html);
  doc.peDoctype = m ? m[1] : '<!DOCTYPE html>';
  for (const el of doc.body.querySelectorAll(`[${ID_ATTR}]`)) {
    const n = Number(el.getAttribute(ID_ATTR).slice(1));
    if (n > counter) counter = n;
  }
  assignIds(doc.body);
  return doc;
}

export function assignIds(root) {
  for (const el of [root, ...root.querySelectorAll('*')]) {
    if (!el.hasAttribute(ID_ATTR)) el.setAttribute(ID_ATTR, 'e' + ++counter);
  }
}

export const byId = (doc, id) => doc.querySelector(`[${ID_ATTR}="${CSS.escape(id)}"]`);

// The page exactly as it should be written to disk: no editor attributes or nodes.
export function serializeClean(doc) {
  const root = doc.documentElement.cloneNode(true);
  root.querySelectorAll('[data-pe-ui]').forEach((n) => n.remove());
  for (const el of [root, ...root.querySelectorAll('*')]) {
    el.removeAttribute(ID_ATTR);
    el.removeAttribute('contenteditable');
  }
  return `${doc.peDoctype}\n${root.outerHTML}\n`;
}

// The model with ids kept, for rendering into the view iframe.
export function serializeForView(doc) {
  const root = doc.documentElement.cloneNode(true);
  const head = root.querySelector('head');
  const base = doc.createElement('base');
  base.setAttribute('href', '/');
  base.setAttribute('data-pe-ui', '');
  head.prepend(base);
  return `${doc.peDoctype}\n${root.outerHTML}`;
}

// Undo snapshots: the body markup with ids.
export const snapshot = (doc) => doc.body.innerHTML;
export function restore(doc, snap) { doc.body.innerHTML = snap; }
