---
name: page-editor
description: Use when Emma wants to edit one of the FEMMA funnel pages visually in the browser ("תפתח את הדף לעריכה", "עורך דפים", "לערוך את הדף", "לשנות טקסט בדף", "להחליף תמונה בדף", "לשכפל / למחוק בלוק"), or when a page-editor PE_REQUEST event arrives from the running editor. Only for the single-file pages in this folder: site/index.html and site/vsl/index.html.
---

# page-editor

## Overview

A local visual editor for one `index.html` page. Emma edits text, blocks, items and images in the browser herself. You:
1. launch the editor;
2. build what she asks for through ✨ / "+ בלוק חדש כאן" / 🎙️ voice tour (PE_REQUEST);
3. keep the rules in `CLAUDE.md` and in the handoff file (brand, health claims, no publishing without approval).

Edits she makes by hand cost nothing. A request is a real task: do it as well as you would in chat.

**Skill dir:** `.claude/skills/page-editor` inside this project. Needs Node.js 18+ and git. No npm install.

## The pages

| Page | File |
|---|---|
| דף 1 - הרשמה להדרכה | `site/index.html` |
| דף 2 - ההדרכה (VSL) | `site/vsl/index.html` |

## Launch

1. **Start the server** with Bash `run_in_background: true`, from the project root. It opens the browser itself:
   ```bash
   node .claude/skills/page-editor/server.mjs "site/index.html"
   ```
   For both pages at once, start a second server with `"site/vsl/index.html"`; it takes the next free port.
2. **Wait for `PE_READY <url> <token> <stateDir>`** in the task output, using a short `until grep -q PE_READY` loop. Save the three values. `<stateDir>/server.json` holds them too.
3. **Check the queue left over from earlier sessions:** `grep -l '"status": "pending"' "<stateDir>"/requests/*.json`. Handle any pending request first.
4. **Watch for requests** (Monitor tool, timeout 1800000, re-arm on expiry while the server runs):
   ```bash
   tail -n0 -F "<stateDir>/events.log" | grep --line-buffered -E "PE_REQUEST |PE_ERROR|PE_STOP"
   ```
   No Monitor tool? Tell Emma to write "בדוק בקשות" in chat after she sends one, and then check `requests/` for pending files.
5. **Tell Emma in Hebrew:** the editor is open (give the URL); the `?` button explains the controls; ✨ on a block, "+ בלוק חדש כאן", or 🎙️ (talk and touch the page, Chrome only) sends work to you while this chat is open.

## Handling `PE_REQUEST <id> <path>`

The editor never locks. Emma can send several requests in a row; each shows in the editor's queue as ⏳ → 🔧 → ✓.
- **Batch:** list every pending request (`grep -l '"status": "pending"' <stateDir>/requests/*.json`) and handle them all in the same turn. Mark each one started first:
  `curl -s -X POST "<origin>/__pe/start/<id>" -H "x-pe-token: <token>" -H "origin: <origin>" -H "content-type: application/json" -d '{}'`
- **Keep each request fast:** small exact edits to the file, no full rewrites.

1. **Read the JSON.** Fields:
   - `kind`: `edit` (change something) or `insert` (a new block right after the block).
   - `scope`: `block` (the whole block), `area` (a smaller part she marked; it is in `targetHTML`, and `blockHTML` is the block around it), `page` (no target).
   - `text`: Emma's words.
   - `blockIndex`, `blockHTML`, `snippet`: they locate the block. `blockIndex: null` = the whole page.
   - **`walkthrough` (🎙️ voice tour):** she talked about the page and touched points on it. Each item: `n` (pin number), `snippet`, `targetHTML`, `blockIndex` / `blockHTML`, `said` (the words matched to that touch). `transcript` is the whole talk with `[📍N]` markers; `viewport` is `mobile` / `desktop`.
     - Each pin is its own small task, in pin order. The split is approximate: trust `transcript` when `said` reads cut off.
     - Chrome transcribes the Hebrew: fix obvious mis-hearings by context; never paste transcript words into the page as copy unless she dictated the exact text.
     - In chat, report per pin: `📍N - what changed` (or why not).
2. **Locate the target** in the page and change only what was marked, unless the text asks for more. The editor saved just before sending, so the file is current.
3. **Work in the page's own design language:** copy the structure and classes of a nearby similar block; no new colours, fonts or frameworks; a missing real asset becomes a visible placeholder `[ ... ]`. Never remove ids the page script uses (`getElementById`).
   - **Copy:** Emma's own words and the rules in the handoff file (no promise of pregnancy or cure, short hyphen "-" never a long dash). A change to the locked copy goes to "לבדוק עם ליאור" in `התקדמות.md` unless Emma asked for it explicitly.
4. **Mark it done.** The editor reloads by itself and marks the request ✓:
   ```bash
   curl -s -X POST "<origin>/__pe/done/<id>" -H "x-pe-token: <token>" -H "origin: <origin>" \
     -H "content-type: application/json" -d '{"note":"<one short Hebrew line: what changed>"}'
   ```
   If you cannot do it, still call `done`, put the reason in `note`, and explain in chat.
5. **Show her the change:** open `<url>&focus=<first words of the changed text, URL-encoded>`.
   - Mac: `open "<url>&focus=..."` · Windows (PowerShell): `Start-Process "<url>&focus=..."`.

## Publishing

Direct publishing is **off** in this copy. The publish button sends a request to you ("תפרסם את הדף לאוויר").
Never publish, deploy or connect a domain without Emma's explicit approval in chat, and only after the open items in the handoff file are closed (form connected, video embedded, lawyer check). Coordinate with Lior before the first launch.

## Quick reference

| Need | How |
|---|---|
| Stop the editor | Stop the background server task |
| Restore an older version | Every save is a git commit: `git log -- site/` · backups in `<stateDir>/backups/` |
| Images | The editor's image button saves new images next to the page (`site/img/`, `site/vsl/img/`) |

## Common mistakes

- **Editing the file outside a request while Emma has unsaved changes.** She gets a banner and must choose. Warn her first.
- **Forgetting `done`.** The request stays "working" in her queue.
- **Pasting a voice transcript into the page as copy.** It is a note, not text for the page.
