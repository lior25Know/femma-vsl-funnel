// Mutations on the clean model. Each returns a truthy value when it changed something.
import { assignIds, byId, ID_ATTR } from './model.js';

const SKIP = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE']);
const blankText = (n) => n && n.nodeType === 3 && !n.textContent.trim();

export function opDelete(doc, id) {
  const el = byId(doc, id);
  if (!el) return false;
  if (blankText(el.previousSibling)) el.previousSibling.remove();
  el.remove();
  return true;
}

// The copy loses every id attribute so links, the form and scripts keep pointing at the original.
export function opDuplicate(doc, id) {
  const el = byId(doc, id);
  if (!el) return null;
  const clone = el.cloneNode(true);
  for (const n of [clone, ...clone.querySelectorAll('*')]) { n.removeAttribute('id'); n.removeAttribute(ID_ATTR); }
  const ws = blankText(el.previousSibling) ? el.previousSibling.textContent : '\n';
  el.after(doc.createTextNode(ws), clone);
  assignIds(clone);
  return clone.getAttribute(ID_ATTR);
}

// Swaps with the neighbouring element, leaving the whitespace between them where it was.
export function opMove(doc, id, dir) {
  const el = byId(doc, id);
  if (!el) return false;
  let sib = dir < 0 ? el.previousElementSibling : el.nextElementSibling;
  while (sib && SKIP.has(sib.tagName)) sib = dir < 0 ? sib.previousElementSibling : sib.nextElementSibling;
  if (!sib) return false;
  const placeholder = doc.createComment('');
  el.replaceWith(placeholder);
  sib.replaceWith(el);
  placeholder.replaceWith(sib);
  return true;
}

export function opToggleBg(doc, id, cls) {
  const el = byId(doc, id);
  if (!el || !cls) return false;
  el.classList.toggle(cls);
  return true;
}

// Removes an image; a figure/picture/link that only wraps it (plus caption) goes with it.
export function imageRemovalTarget(el) {
  let target = el;
  for (let p = target.parentElement; p && ['FIGURE', 'PICTURE', 'A'].includes(p.tagName); p = target.parentElement) {
    const others = [...p.children].filter((c) => c !== target && !['FIGCAPTION', 'SOURCE'].includes(c.tagName));
    if (others.length || (p.tagName === 'A' && p.textContent.trim())) break;
    target = p;
  }
  return target;
}

export function opRemoveImage(doc, id) {
  const el = byId(doc, id);
  if (!el) return false;
  return opDelete(doc, imageRemovalTarget(el).getAttribute(ID_ATTR));
}

export function opSetImage(doc, id, src, width, height) {
  const el = byId(doc, id);
  if (!el) return false;
  if (el.tagName === 'VIDEO') { el.setAttribute('poster', src); return true; }
  el.setAttribute('src', src);
  if (width && height) { el.setAttribute('width', String(width)); el.setAttribute('height', String(height)); }
  el.removeAttribute('srcset');
  el.removeAttribute('sizes');
  if (el.parentElement?.tagName === 'PICTURE') el.parentElement.querySelectorAll('source').forEach((s) => s.remove());
  return true;
}

// Cleans markup typed in the view: browser junk out, fresh ids in.
export function cleanEditedHTML(doc, html, previousHTML = '') {
  const tpl = doc.createElement('template');
  tpl.innerHTML = html;
  const root = tpl.content;
  root.querySelectorAll('[data-pe-ui], font').forEach((n) => (n.tagName === 'FONT' ? n.replaceWith(...n.childNodes) : n.remove()));
  for (const el of root.querySelectorAll('*')) {
    el.removeAttribute(ID_ATTR);
    el.removeAttribute('contenteditable');
    el.removeAttribute('spellcheck');
  }
  // Chrome wraps merged text in classless styled spans; unwrap them.
  for (const span of root.querySelectorAll('span[style]:not([class])')) span.replaceWith(...span.childNodes);
  let out = tpl.innerHTML;
  if (/<br>\s*$/.test(out) && !/<br>\s*$/.test(previousHTML)) out = out.replace(/<br>\s*$/, '');
  return out;
}

export function opSetHTML(doc, id, html) {
  const el = byId(doc, id);
  if (!el) return false;
  const next = cleanEditedHTML(doc, html, el.innerHTML);
  for (const c of el.querySelectorAll('*')) c.removeAttribute(ID_ATTR); // compare content, not ids
  const before = el.innerHTML;
  el.innerHTML = next;
  assignIds(el);
  return before !== next;
}
