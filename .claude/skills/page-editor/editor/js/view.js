// The live view: renders the model into an iframe (where the page's own scripts run),
// draws the editing overlay, and turns clicks and typing into edits on the model.
import { serializeForView, byId, ID_ATTR } from './model.js';
import { getBlocks, itemFor, blockOf, textTargetFor, altClass, markerClass } from './detect.js';

// Injected into the page: instant animations so re-renders don't flicker, no scrollbar in the phone frame.
const VIEW_CSS = `
html{scroll-behavior:auto!important;scrollbar-width:none}
html::-webkit-scrollbar{display:none}
*,*::before,*::after{transition-duration:0s!important;transition-delay:0s!important;animation-duration:0s!important;animation-delay:0s!important}
[contenteditable]{outline:2px solid #4f7cff!important;outline-offset:4px!important;cursor:text!important}
`;

const UI_CSS = `
#pe-ui{all:initial;position:fixed;inset:0;pointer-events:none;z-index:2147483647;direction:rtl}
#pe-ui *{box-sizing:border-box}
#pe-ui .box{position:fixed;display:none;pointer-events:none;border-radius:6px}
#pe-ui .box.block{border:2px dashed #4f7cff}
#pe-ui .box.item{border:1.5px solid #f59e0b}
#pe-ui .bar{position:fixed;display:none;gap:2px;padding:3px;border-radius:9px;pointer-events:auto;box-shadow:0 4px 16px rgba(0,0,0,.28);align-items:center}
#pe-ui .bar.block{background:#18181d}
#pe-ui .bar.item{background:#b86e00}
#pe-ui .bar.text{background:#18181d}
#pe-ui .tag{color:#a4a7b3;font:600 11px/1 "Segoe UI",Arial,sans-serif;padding:0 6px}
#pe-ui .bar.item .tag{color:#ffe2b0}
#pe-ui .b{all:unset;cursor:pointer;color:#fff;padding:6px 8px;border-radius:6px;font:600 12.5px/1 "Segoe UI",Arial,sans-serif;white-space:nowrap}
#pe-ui .b:hover{background:rgba(255,255,255,.16)}
#pe-ui .b.del:hover{background:#d64545}
#pe-ui .b.ai{color:#b9c8ff}
#pe-ui .insert{all:unset;position:fixed;display:none;pointer-events:auto;cursor:pointer;transform:translate(-50%,-50%);background:#4f7cff;color:#fff;font:700 12.5px/1 "Segoe UI",Arial,sans-serif;padding:7px 12px;border-radius:999px;box-shadow:0 4px 14px rgba(79,124,255,.45);white-space:nowrap}
#pe-ui .bar.media{background:rgba(24,24,29,.9);transform:translate(-50%,-50%)}
#pe-ui .box.area{border:2.5px solid #8b5cf6;background:rgba(139,92,246,.10)}
#pe-ui .bar.area{background:#6d3fd6}
#pe-ui .bar.area .tag{color:#e4dbff}
#pe-ui .box.flash{border:3px solid #1f9d55;background:rgba(31,157,85,.10);box-shadow:0 0 0 6px rgba(31,157,85,.18)}
#pe-ui .pin{position:fixed;display:none;width:26px;height:26px;border-radius:50%;background:#d93025;color:#fff;font:800 13px/1 "Segoe UI",Arial,sans-serif;align-items:center;justify-content:center;box-shadow:0 0 0 3px #fff,0 3px 10px rgba(0,0,0,.35);pointer-events:none}
#pe-ui .flashtag{position:fixed;display:none;background:#1f9d55;color:#fff;font:700 12.5px/1 "Segoe UI",Arial,sans-serif;padding:6px 10px;border-radius:999px;pointer-events:none}
`;

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const idOf = (el) => el?.getAttribute(ID_ATTR) || null;

export function createView(stage, hooks) {
  const frames = [makeFrame(), makeFrame()];
  let active = 0;
  let st = null;        // state of the visible render
  let editing = null;   // { id, el, startHTML }
  let seq = 0;
  let resolvers = [];
  let blankTimer = 0; // frees the hidden frame; cancelled when a new render needs that frame

  function makeFrame() {
    const f = document.createElement('iframe');
    f.title = 'הדף';
    stage.append(f);
    return f;
  }

  const model = () => hooks.model();
  const viewEl = (id) => (id && st ? st.vdoc.querySelector(`[${ID_ATTR}="${CSS.escape(id)}"]`) : null);

  // The model element behind a node of the view (inner nodes created while typing have no twin; walk up).
  function modelFor(node) {
    const doc = model();
    for (let n = node; n && n.nodeType === 1; n = n.parentElement) {
      const id = n.getAttribute(ID_ATTR);
      if (id) { const m = byId(doc, id); if (m) return m; }
    }
    return null;
  }

  // ---------- render ----------
  function render({ keepScroll = true } = {}) {
    finishEdit();
    clearTimeout(blankTimer);
    const mySeq = ++seq;
    const cur = frames[active];
    const next = frames[1 - active];
    const y = keepScroll && st ? st.win.scrollY : 0;
    const html = serializeForView(model()).replace(/<head([^>]*)>/i, `<head$1><style data-pe-ui>${VIEW_CSS}</style>`);
    return new Promise((resolve) => {
      resolvers.push(resolve);
      next.onload = async () => {
        if (mySeq !== seq) return; // a newer render replaced this one
        const vdoc = next.contentDocument;
        const win = next.contentWindow;
        try { await Promise.race([vdoc.fonts.ready, wait(700)]); } catch {}
        setup(vdoc, win);
        win.scrollTo(0, y);
        await new Promise((r) => win.requestAnimationFrame(r));
        win.scrollTo(0, y);
        next.classList.add('active');
        cur.classList.remove('active');
        active = 1 - active;
        cur.onload = null;
        // Keyboard focus follows the view, so shortcuts keep working after the swap.
        if (document.activeElement === cur || document.activeElement === document.body) win.focus();
        blankTimer = setTimeout(() => { if (frames[active] !== cur) cur.srcdoc = '<!doctype html><title></title>'; }, 60);
        const done = resolvers; resolvers = [];
        done.forEach((r) => r());
        hooks.onRendered?.();
      };
      next.srcdoc = html;
    });
  }

  function setup(vdoc, win) {
    const doc = model();
    vdoc.querySelectorAll('details').forEach((d) => { d.open = true; }); // view only: every FAQ answer is reachable
    const blocks = getBlocks(doc).filter((m) => {
      const v = vdoc.querySelector(`[${ID_ATTR}="${CSS.escape(idOf(m))}"]`);
      return v && win.getComputedStyle(v).position !== 'fixed' && v.getBoundingClientRect().height > 0;
    });
    st = {
      vdoc, win, blockSet: new Set(blocks), blocks,
      alt: altClass(doc), marker: markerClass(doc),
      hover: { block: null, item: null, text: null, img: null },
    };
    st.ui = buildUI(vdoc);
    const opts = { capture: true };
    vdoc.addEventListener('mousemove', (e) => { st.pendingTarget = e.target; st.pointer = { x: e.clientX, y: e.clientY }; scheduleHover(); }, opts);
    vdoc.documentElement.addEventListener('mouseleave', () => { st.hover = { block: null, item: null, text: null, img: null }; draw(); });
    vdoc.addEventListener('click', onClick, opts);
    vdoc.addEventListener('submit', (e) => e.preventDefault(), opts);
    vdoc.addEventListener('keydown', onKey, opts);
    vdoc.addEventListener('paste', onPaste, opts);
    vdoc.addEventListener('input', onInput, opts);
    vdoc.addEventListener('dragover', onDragOver, opts);
    vdoc.addEventListener('drop', onDrop, opts);
    win.addEventListener('scroll', scheduleDraw, { passive: true });
    win.addEventListener('resize', scheduleDraw);
  }

  // ---------- overlay ----------
  function buildUI(vdoc) {
    const style = vdoc.createElement('style');
    style.setAttribute('data-pe-ui', '');
    style.textContent = UI_CSS;
    vdoc.head.append(style);
    const dyn = vdoc.createElement('style');
    dyn.setAttribute('data-pe-ui', '');
    vdoc.head.append(dyn);

    const root = vdoc.createElement('div');
    root.id = 'pe-ui';
    root.setAttribute('data-pe-ui', '');
    vdoc.documentElement.append(root);
    const el = (tag, cls, html = '') => { const n = vdoc.createElement(tag); n.className = cls; n.innerHTML = html; root.append(n); return n; };
    const btn = (bar, act, label, title, cls = '') => {
      const b = vdoc.createElement('button');
      b.type = 'button'; b.className = 'b ' + cls; b.textContent = label; b.title = title; b.dataset.act = act;
      bar.append(b);
      return b;
    };

    const ui = {
      root,
      dyn,
      blockBox: el('div', 'box block'),
      itemBox: el('div', 'box item'),
      blockBar: el('div', 'bar block', '<span class="tag">בלוק</span>'),
      itemBar: el('div', 'bar item', '<span class="tag">פריט</span>'),
      textBar: el('div', 'bar text'),
      insert: el('button', 'insert', '+ בלוק חדש כאן'),
      media: el('div', 'bar media'),
      areaBox: el('div', 'box area'),
      areaBar: el('div', 'bar area', '<span class="tag">אזור</span>'),
      flashBox: el('div', 'box flash'),
      flashTag: el('div', 'flashtag', '✓ השתנה כאן'),
    };
    btn(ui.blockBar, 'dup', '⧉ שכפל', 'שכפול הבלוק');
    btn(ui.blockBar, 'up', '↑', 'הזזה למעלה');
    btn(ui.blockBar, 'down', '↓', 'הזזה למטה');
    if (st.alt) btn(ui.blockBar, 'bg', '◐ רקע', 'החלפת רקע (רגיל / חלופי)');
    btn(ui.blockBar, 'ask', '✨ Claude', 'בקשה מ-Claude על הבלוק הזה', 'ai');
    btn(ui.blockBar, 'del', '🗑', 'מחיקת הבלוק', 'del');
    btn(ui.itemBar, 'dup', '⧉ שכפל', 'שכפול הפריט');
    btn(ui.itemBar, 'up', '↑', 'הזזה למעלה');
    btn(ui.itemBar, 'down', '↓', 'הזזה למטה');
    btn(ui.itemBar, 'ask', '✨', 'בקשה מ-Claude על הפריט הזה', 'ai');
    btn(ui.itemBar, 'del', '🗑', 'מחיקת הפריט', 'del');
    btn(ui.textBar, 'bold', 'B', 'הדגשה (Ctrl+B)').style.fontWeight = '900';
    btn(ui.textBar, 'underline', 'U', 'קו תחתון (Ctrl+U)').style.textDecoration = 'underline';
    if (st.marker) btn(ui.textBar, 'marker', '🖍 מרקר', 'מרקר על הטקסט המסומן');
    btn(ui.textBar, 'ask', '✨', 'בקשה מ-Claude על הטקסט הזה', 'ai');
    btn(ui.textBar, 'done', '✓ סיום', 'סיום עריכה (Esc)');
    ui.mediaReplace = btn(ui.media, 'replace', '🖼 החלף', 'החלפת התמונה');
    ui.mediaRemove = btn(ui.media, 'remove', '🗑 הסר', 'הסרת התמונה מהדף', 'del');
    btn(ui.media, 'ask', '✨', 'בקשה מ-Claude על התמונה', 'ai');
    btn(ui.areaBar, 'grow', '⬆ אזור גדול יותר', 'לסמן את האזור שמסביב');
    btn(ui.areaBar, 'ask', '✨ כתוב בקשה על האזור', 'לשלוח ל-Claude בקשה או הערה על האזור המסומן', 'ai');
    btn(ui.areaBar, 'cancel', '✕', 'ביטול הסימון (Esc)');

    // Buttons keep focus and selection in the edited text.
    root.addEventListener('mousedown', (e) => { if (e.target.closest('button')) e.preventDefault(); });
    ui.blockBar.addEventListener('click', (e) => barAction(e, st.hover.block));
    ui.itemBar.addEventListener('click', (e) => barAction(e, st.hover.item));
    ui.insert.addEventListener('click', () => hooks.onAction('insert', st.hover.block));
    ui.media.addEventListener('click', (e) => {
      const act = e.target.closest('[data-act]')?.dataset.act;
      const id = st.hover.img;
      if (!act || !id) return;
      if (act === 'replace') pickImage(id);
      else if (act === 'remove') hooks.onAction('del-img', id);
      else hooks.onAction('ask', id);
    });
    ui.textBar.addEventListener('click', (e) => {
      const act = e.target.closest('[data-act]')?.dataset.act;
      if (act === 'bold' || act === 'underline') { st.vdoc.execCommand(act); commitText(); }
      else if (act === 'marker') applyMarker();
      else if (act === 'done') finishEdit();
      else if (act === 'ask') { const id = editing?.id; finishEdit(); if (id) hooks.onAction('ask', id); }
    });
    ui.areaBar.addEventListener('click', (e) => {
      const act = e.target.closest('[data-act]')?.dataset.act;
      if (act === 'grow') growArea();
      else if (act === 'ask' && picked) hooks.onAction('ask-area', picked);
      else if (act === 'cancel') setPicking(false);
    });
    return ui;
  }

  function barAction(e, id) {
    const act = e.target.closest('[data-act]')?.dataset.act;
    if (act && id) hooks.onAction(act, id);
  }

  let hoverRaf = 0, drawRaf = 0;
  function scheduleHover() { if (!hoverRaf) hoverRaf = st.win.requestAnimationFrame(() => { hoverRaf = 0; updateHover(st.pendingTarget); }); }
  function scheduleDraw() { if (!drawRaf && st) drawRaf = st.win.requestAnimationFrame(() => { drawRaf = 0; draw(); }); }

  function updateHover(target) {
    if (!target || target.nodeType !== 1 || target.closest('[data-pe-ui]')) return; // over our own UI: keep
    const m = modelFor(target);
    if (picking || touring) {
      st.hover = { block: null, item: null, text: null, img: null, area: picking && picked ? null : idOf(m) };
      return draw();
    }
    if (!m) { st.hover = { block: null, item: null, text: null, img: null }; return draw(); }
    const media = target.closest('img, video[poster]');
    let item = idOf(itemFor(m, st.blockSet));
    // The item bar sits just above its item: keep the item while the pointer travels up to the bar.
    const prev = st.hover.item;
    if (prev && item !== prev && st.pointer) {
      const r = viewEl(prev)?.getBoundingClientRect();
      const p = st.pointer;
      if (r && p.x >= r.left && p.x <= r.right && p.y >= r.top - 40 && p.y <= r.top + 4) item = prev;
    }
    st.hover = {
      block: idOf(blockOf(m, st.blockSet)),
      item,
      text: editing ? null : idOf(textTargetFor(m)),
      img: media ? idOf(modelFor(media)) : null,
    };
    if (media) {
      const isVideo = media.tagName === 'VIDEO';
      st.ui.mediaReplace.textContent = isVideo ? '🖼 החלף תמונת פתיחה' : '🖼 החלף';
      st.ui.mediaRemove.style.display = isVideo ? 'none' : '';
    }
    draw();
  }

  function show(node, on) { node.style.display = on ? (node.classList.contains('bar') ? 'flex' : 'block') : 'none'; }

  function draw() {
    if (!st) return;
    const { ui, win, hover } = st;
    const W = win.innerWidth, H = win.innerHeight;
    const rect = (id) => viewEl(id)?.getBoundingClientRect() || null;
    const box = (node, r) => { show(node, !!r); if (r) Object.assign(node.style, { top: r.top + 'px', left: r.left + 'px', width: r.width + 'px', height: r.height + 'px' }); };

    // Green frame around what just changed (after Claude's edits).
    const rf = st.flash ? rect(st.flash) : null;
    box(ui.flashBox, rf);
    show(ui.flashTag, !!rf);
    if (rf) Object.assign(ui.flashTag.style, { top: Math.max(4, rf.top - 30) + 'px', right: Math.max(6, W - rf.right) + 'px', left: 'auto' });

    // Voice-tour pins (stay on the page until the tour is sent or discarded).
    ui.pins = ui.pins || [];
    pins.forEach((p, i) => {
      let node = ui.pins[i];
      if (!node) { node = st.vdoc.createElement('div'); node.className = 'pin'; st.ui.root.append(node); ui.pins[i] = node; }
      node.textContent = p.n;
      const r = rect(p.id);
      node.style.display = r ? 'flex' : 'none';
      if (r) Object.assign(node.style, { top: Math.max(2, r.top - 12) + 'px', left: Math.min(W - 30, Math.max(2, r.right - 14)) + 'px' });
    });
    ui.pins.slice(pins.length).forEach((n) => { n.style.display = 'none'; });

    // Area-pick mode: only the purple selection is drawn. The voice tour shows what a touch would mark.
    const ra = picking ? rect(picked || hover.area) : touring ? rect(hover.area) : null;
    box(ui.areaBox, ra);
    show(ui.areaBar, !!(picking && picked && ra));
    if (picking && picked && ra) {
      // Above the area when there is room; otherwise pinned inside it, always on screen.
      const top = ra.top - 40 >= 4 ? ra.top - 40 : Math.min(Math.max(ra.top + 6, 8), H - 44);
      Object.assign(ui.areaBar.style, { top: top + 'px', right: Math.max(6, W - ra.right) + 'px', left: 'auto' });
    }
    if (picking || touring) {
      ui.dyn.textContent = touring ? '*{cursor:pointer!important}' : '*{cursor:crosshair!important}';
      [ui.blockBox, ui.blockBar, ui.insert, ui.itemBox, ui.itemBar, ui.media, ui.textBar].forEach((n) => show(n, false));
      return;
    }

    const rb = rect(hover.block);
    box(ui.blockBox, rb);
    show(ui.blockBar, !!rb);
    show(ui.insert, !!rb);
    if (rb) {
      const top = Math.min(Math.max(rb.top + 6, 6), rb.bottom - 40);
      Object.assign(ui.blockBar.style, { top: top + 'px', right: Math.max(6, W - rb.right + 6) + 'px', left: 'auto' });
      Object.assign(ui.insert.style, { top: Math.min(rb.bottom, H - 18) + 'px', left: (rb.left + rb.width / 2) + 'px' });
    }

    const ri = hover.item && hover.item !== hover.block ? rect(hover.item) : null;
    box(ui.itemBox, ri);
    show(ui.itemBar, !!ri);
    if (ri) {
      const above = ri.top - 36;
      Object.assign(ui.itemBar.style, { top: (above >= 4 ? above : ri.top + 4) + 'px', left: Math.max(6, ri.left) + 'px', right: 'auto' });
    }

    const rm = rect(hover.img);
    show(ui.media, !!rm && !editing);
    if (rm) Object.assign(ui.media.style, { top: (rm.top + rm.height / 2) + 'px', left: (rm.left + rm.width / 2) + 'px' });

    ui.dyn.textContent = hover.text && !editing
      ? `[${ID_ATTR}="${CSS.escape(hover.text)}"]{outline:1.5px dashed rgba(79,124,255,.85)!important;outline-offset:3px!important;cursor:text!important}`
      : '';

    show(ui.textBar, !!editing);
    if (editing) {
      const r = editing.el.getBoundingClientRect();
      const top = r.top - 46 > 4 ? r.top - 46 : r.bottom + 10;
      Object.assign(ui.textBar.style, { top: top + 'px', right: Math.max(6, W - r.right) + 'px', left: 'auto' });
    }
  }

  // ---------- clicks: text editing, images, navigation blocking ----------
  function onClick(e) {
    const t = e.target;
    if (t.nodeType !== 1 || t.closest('[data-pe-ui]')) return;
    if (touring) { // voice tour: a touch drops a numbered pin, nothing else happens
      e.preventDefault();
      e.stopPropagation();
      const m = modelFor(t);
      if (!m) return;
      pins.push({ n: pins.length + 1, id: idOf(m) });
      draw();
      hooks.onTourTouch?.(idOf(m), pins.length);
      return;
    }
    if (picking) { // area pick: the click selects, nothing else happens
      e.preventDefault();
      e.stopPropagation();
      picked = idOf(modelFor(t));
      return draw();
    }
    if (t.closest('a, summary, label, button, input[type="submit"], input[type="checkbox"], input[type="radio"]')) e.preventDefault();
    if (editing && editing.el.contains(t)) return;
    const img = t.closest('img');
    if (img) { e.preventDefault(); finishEdit(); return pickImage(idOf(modelFor(img))); }
    const m = modelFor(t);
    const textM = m && textTargetFor(m);
    if (textM) startEdit(idOf(textM), e.clientX, e.clientY);
    else finishEdit();
  }

  function startEdit(id, x, y) {
    finishEdit();
    const v = viewEl(id);
    const m = byId(model(), id);
    if (!v || !m) return;
    hooks.onTextStart(id);
    v.innerHTML = m.innerHTML; // edit the source text, not what the page's scripts made of it
    v.setAttribute('contenteditable', 'true');
    v.setAttribute('spellcheck', 'false');
    v.focus({ preventScroll: true });
    const range = x != null && st.vdoc.caretRangeFromPoint?.(x, y);
    if (range && v.contains(range.startContainer)) {
      const sel = st.win.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
    }
    editing = { id, el: v, startHTML: m.innerHTML };
    st.hover.text = null;
    draw();
  }

  let commitTimer = 0;
  function commitText() {
    clearTimeout(commitTimer);
    if (editing) hooks.onTextCommit(editing.id, editing.el.innerHTML);
  }

  function finishEdit() {
    if (!editing) return;
    commitText();
    const { id, el, startHTML } = editing;
    editing = null;
    el.removeAttribute('contenteditable');
    el.removeAttribute('spellcheck');
    const m = byId(model(), id);
    if (m) el.innerHTML = m.innerHTML; // inner ids back in sync with the model
    hooks.onTextEnd(id, startHTML);
    draw();
  }

  function onInput() {
    if (!editing) return;
    clearTimeout(commitTimer);
    commitTimer = setTimeout(commitText, 250);
    scheduleDraw();
  }

  function onKey(e) {
    const mod = e.ctrlKey || e.metaKey;
    if (mod && e.code === 'KeyS') { e.preventDefault(); return hooks.onKey('save'); }
    if (picking && e.key === 'Escape') { e.preventDefault(); return setPicking(false); }
    if (editing) {
      if (e.key === 'Escape') { e.preventDefault(); finishEdit(); }
      else if (e.key === 'Enter') { e.preventDefault(); st.vdoc.execCommand('insertLineBreak'); }
      else if (mod && e.code === 'KeyB') { e.preventDefault(); st.vdoc.execCommand('bold'); commitText(); }
      else if (mod && e.code === 'KeyU') { e.preventDefault(); st.vdoc.execCommand('underline'); commitText(); }
      return;
    }
    if (mod && e.code === 'KeyZ' && !e.shiftKey) { e.preventDefault(); hooks.onKey('undo'); }
    else if (mod && (e.code === 'KeyY' || (e.code === 'KeyZ' && e.shiftKey))) { e.preventDefault(); hooks.onKey('redo'); }
  }

  function onPaste(e) {
    if (!editing) return;
    e.preventDefault();
    const text = (e.clipboardData.getData('text/plain') || '').replace(/\s*\n\s*/g, ' ');
    st.vdoc.execCommand('insertText', false, text);
  }

  function applyMarker() {
    if (!editing || !st.marker) return;
    const sel = st.win.getSelection();
    if (!sel.rangeCount || sel.isCollapsed) return hooks.onNotice('קודם מסמנים את המילים שרוצים להדגיש');
    const range = sel.getRangeAt(0);
    if (!editing.el.contains(range.commonAncestorContainer)) return;
    const anchor = range.commonAncestorContainer.nodeType === 1 ? range.commonAncestorContainer : range.commonAncestorContainer.parentElement;
    const existing = anchor.closest('.' + CSS.escape(st.marker));
    if (existing && editing.el.contains(existing)) existing.replaceWith(...existing.childNodes);
    else {
      const span = st.vdoc.createElement('span');
      span.className = st.marker;
      span.append(range.extractContents());
      range.insertNode(span);
    }
    sel.removeAllRanges();
    commitText();
    scheduleDraw();
  }

  // ---------- voice tour ----------
  let touring = false;
  let pins = [];
  function setTouring(on) {
    finishEdit();
    if (on && picking) { picking = false; picked = null; hooks.onPickChange?.(false); }
    touring = !!on;
    if (st) st.hover = { block: null, item: null, text: null, img: null, area: null };
    draw();
  }
  function clearPins() { pins = []; draw(); }

  // ---------- area pick ----------
  let picking = false;
  let picked = null;

  function setPicking(on) {
    finishEdit();
    picking = !!on;
    picked = null;
    if (st) st.hover = { block: null, item: null, text: null, img: null, area: null };
    draw();
    hooks.onPickChange?.(picking);
  }

  function growArea() {
    const m = picked && byId(model(), picked);
    const parent = m?.parentElement;
    if (parent && parent.tagName !== 'BODY' && parent.tagName !== 'HTML' && parent.hasAttribute(ID_ATTR)) {
      picked = idOf(parent);
      draw();
    }
  }

  // ---------- show a change ----------
  let flashTimer = 0;
  function flash(id, ms = 4500) {
    const v = viewEl(id);
    if (!v || !st) return false;
    const r = v.getBoundingClientRect();
    const H = st.win.innerHeight;
    // Tall regions: show their top; short ones: centre them.
    const y = st.win.scrollY + r.top - (r.height > H * 0.7 ? 70 : (H - r.height) / 2);
    st.win.scrollTo(0, Math.max(0, y));
    st.flash = id;
    draw();
    clearTimeout(flashTimer);
    flashTimer = setTimeout(() => { if (st) { st.flash = null; draw(); } }, ms);
    return true;
  }

  // ---------- images ----------
  function pickImage(id) {
    const v = viewEl(id);
    if (id && v) hooks.onImage(id, v.getBoundingClientRect().width, null);
  }

  function mediaUnder(target) {
    return target?.nodeType === 1 ? target.closest('img, video[poster]') : null;
  }

  function onDragOver(e) {
    if (mediaUnder(e.target) && [...(e.dataTransfer?.types || [])].includes('Files')) {
      e.preventDefault();
      updateHover(e.target);
    } else if (editing) e.preventDefault();
  }

  function onDrop(e) {
    const media = mediaUnder(e.target);
    const file = e.dataTransfer?.files?.[0];
    e.preventDefault();
    if (media && file && file.type.startsWith('image/')) {
      hooks.onImage(idOf(modelFor(media)), media.getBoundingClientRect().width, file);
    }
  }

  return {
    render,
    finishEdit,
    isEditing: () => !!editing,
    rendering: () => resolvers.length > 0,
    setPicking,
    setTouring,
    isTouring: () => touring,
    clearPins,
    pinRect: (id) => viewEl(id)?.getBoundingClientRect() || null,
    flash,
    flashed: () => st?.flash || null,
    isPicking: () => picking,
    blockIndexOf: (id) => (st ? st.blocks.findIndex((b) => idOf(b) === id) : -1),
    redraw: scheduleDraw,
  };
}
