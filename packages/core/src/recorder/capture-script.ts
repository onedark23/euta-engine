/**
 * Pure target helpers shared by the recorder and the selector check (SPEC_선택자-점검 candidates):
 * norm/lower/matches/esc, role & accessible-name approximation, match counting, cssPath and
 * targetOf (candidates in priority order). The host must define `isOverlay(el)` and `allEls()`.
 */
export const TARGET_HELPERS = String.raw`  const norm = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
  const lower = (s) => norm(s).toLowerCase();
  const matches = (actual, want, exact) => exact ? norm(actual) === norm(want) : lower(actual).includes(lower(want));
  const esc = (s) => (window.CSS && CSS.escape) ? CSS.escape(s) : String(s).replace(/[^\w-]/g, (c) => '\\' + c);

  // ---- roles & names (approximation of Playwright's ARIA computation) ----
  const INPUT_ROLE = { button: 'button', submit: 'button', reset: 'button', image: 'button', checkbox: 'checkbox', radio: 'radio', range: 'slider', number: 'spinbutton', search: 'searchbox', email: 'textbox', tel: 'textbox', text: 'textbox', url: 'textbox' };
  const TAG_ROLE = { BUTTON: 'button', TEXTAREA: 'textbox', OPTION: 'option', H1: 'heading', H2: 'heading', H3: 'heading', H4: 'heading', H5: 'heading', H6: 'heading', TABLE: 'table', TR: 'row', TD: 'cell', TH: 'columnheader', UL: 'list', OL: 'list', LI: 'listitem', NAV: 'navigation', MAIN: 'main', DIALOG: 'dialog', SUMMARY: 'button' };
  const ROLE_OK = new Set(['button', 'link', 'textbox', 'searchbox', 'checkbox', 'radio', 'combobox', 'listbox', 'option', 'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'switch', 'spinbutton', 'slider', 'heading', 'img', 'cell', 'columnheader', 'rowheader', 'treeitem', 'dialog']);
  const FROM_CONTENT = new Set(['button', 'link', 'heading', 'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'option', 'cell', 'columnheader', 'rowheader', 'checkbox', 'radio', 'switch', 'treeitem', 'row']);
  function implicitRole(el) {
    const tag = el.tagName;
    if (tag === 'A' || tag === 'AREA') return el.hasAttribute('href') ? 'link' : null;
    if (tag === 'INPUT') {
      const type = (el.getAttribute('type') || 'text').toLowerCase();
      if (type === 'password' || type === 'hidden' || type === 'file') return null;
      if (el.hasAttribute('list') && (type === 'text' || type === 'search' || type === 'email' || type === 'tel' || type === 'url')) return 'combobox';
      return INPUT_ROLE[type] || 'textbox';
    }
    if (tag === 'SELECT') return (el.multiple || el.size > 1) ? 'listbox' : 'combobox';
    if (tag === 'IMG') return el.getAttribute('alt') ? 'img' : null;
    return TAG_ROLE[tag] || null;
  }
  function roleOf(el) {
    const r = el.getAttribute('role');
    if (r && r.trim()) return r.trim().split(/\s+/)[0];
    return implicitRole(el);
  }
  const isLabelable = (el) => /^(INPUT|SELECT|TEXTAREA|BUTTON|METER|OUTPUT|PROGRESS)$/.test(el.tagName);
  function ownText(node) {
    if (!node) return '';
    const c = node.cloneNode(true);
    c.querySelectorAll('select, textarea, script, style, input').forEach((n) => n.remove());
    return norm(c.textContent);
  }
  function labelText(el) {
    const parts = [];
    if (el.labels) for (const l of Array.from(el.labels)) parts.push(ownText(l));
    return norm(parts.join(' '));
  }
  function labelledBy(el) {
    const ids = el.getAttribute('aria-labelledby');
    if (!ids) return '';
    return norm(ids.split(/\s+/).map((id) => { const n = document.getElementById(id); return n ? n.textContent : ''; }).join(' '));
  }
  function accName(el, role) {
    const lb = labelledBy(el); if (lb) return lb;
    const al = norm(el.getAttribute('aria-label')); if (al) return al;
    const tag = el.tagName;
    if (tag === 'INPUT') {
      const type = (el.getAttribute('type') || 'text').toLowerCase();
      if (type === 'button' || type === 'submit' || type === 'reset') return norm(el.value) || (type === 'submit' ? 'Submit' : type === 'reset' ? 'Reset' : '');
      if (type === 'image') return norm(el.getAttribute('alt')) || norm(el.title);
      return labelText(el) || norm(el.title) || norm(el.getAttribute('placeholder'));
    }
    if (tag === 'TEXTAREA') return labelText(el) || norm(el.title) || norm(el.getAttribute('placeholder'));
    if (tag === 'SELECT') return labelText(el) || norm(el.title);
    if (tag === 'IMG') return norm(el.getAttribute('alt')) || norm(el.title);
    if (isLabelable(el)) { const l = labelText(el); if (l) return l; }
    if (FROM_CONTENT.has(role)) { const t = norm(el.textContent); if (t) return t; }
    return norm(el.title);
  }
  function labelOf(el) {
    return labelledBy(el) || (isLabelable(el) ? labelText(el) : '') || norm(el.getAttribute('aria-label'));
  }
  function textOf(el) {
    if (el.tagName === 'INPUT') { const ty = (el.getAttribute('type') || '').toLowerCase(); return (ty === 'submit' || ty === 'button' || ty === 'reset') ? norm(el.value) : ''; }
    return norm(el.textContent);
  }

  // ---- match counting per candidate kind ----
  function count(c, exact) {
    if (c.css !== undefined) { try { return document.querySelectorAll(c.css).length; } catch (e) { return 0; } }
    if (c.testId !== undefined) return document.querySelectorAll('[data-testid="' + c.testId.replace(/"/g, '\\"') + '"]').length;
    const els = allEls();
    if (c.role !== undefined) return els.filter((e) => roleOf(e) === c.role && matches(accName(e, c.role), c.name, exact)).length;
    if (c.label !== undefined) return els.filter((e) => { const l = labelOf(e); return !!l && matches(l, c.label, exact); }).length;
    if (c.placeholder !== undefined) return els.filter((e) => e.hasAttribute('placeholder') && matches(e.getAttribute('placeholder'), c.placeholder, exact)).length;
    if (c.text !== undefined) {
      const hit = (e) => !/^(SCRIPT|STYLE|HEAD|TITLE|NOSCRIPT|HTML)$/.test(e.tagName) && matches(textOf(e), c.text, exact);
      // innermost elements containing the text (a parent whose child already matches is not counted)
      return els.filter((e) => hit(e) && !Array.from(e.children).some((k) => hit(k))).length;
    }
    return 0;
  }
  function cssPath(el) {
    const okId = (id) => /^[A-Za-z][\w-]*$/.test(id) && !/\d{4,}/.test(id);
    if (el.id && okId(el.id) && document.querySelectorAll('#' + esc(el.id)).length === 1) return '#' + esc(el.id);
    const parts = [];
    let cur = el;
    while (cur && cur.nodeType === 1 && cur !== document.documentElement) {
      if (cur !== el && cur.id && okId(cur.id) && document.querySelectorAll('#' + esc(cur.id)).length === 1) { parts.unshift('#' + esc(cur.id)); break; }
      let seg = cur.tagName.toLowerCase();
      const parent = cur.parentElement;
      if (parent && cur.tagName !== 'BODY') {
        const same = Array.from(parent.children).filter((k) => k.tagName === cur.tagName);
        if (same.length > 1) seg += ':nth-of-type(' + (same.indexOf(cur) + 1) + ')';
      }
      parts.unshift(seg);
      if (cur.tagName === 'BODY') break;
      cur = parent;
    }
    return parts.join(' > ');
  }
  function targetOf(el) {
    const raw = [];
    const role = roleOf(el);
    if (role && ROLE_OK.has(role)) { const name = accName(el, role); if (name && name.length <= 80) raw.push({ role, name }); }
    const lab = labelOf(el); if (lab && lab.length <= 80) raw.push({ label: lab });
    const ph = norm(el.getAttribute('placeholder')); if (ph) raw.push({ placeholder: ph });
    const tid = el.getAttribute('data-testid'); if (tid) raw.push({ testId: tid });
    if (!/^(INPUT|SELECT|TEXTAREA|BODY|HTML)$/.test(el.tagName) || textOf(el)) { const tx = textOf(el); if (tx && tx.length <= 60) raw.push({ text: tx }); }
    raw.push({ css: cssPath(el) });
    const candidates = [];
    let chosen = null;
    for (const c of raw) {
      const n = count(c, false);
      candidates.push({ target: c, count: n });
      if (chosen) continue;
      if (n === 1) { chosen = c; continue; }
      if (c.css === undefined && c.testId === undefined && n > 1 && count(c, true) === 1) { chosen = Object.assign({}, c, { exact: true }); candidates[candidates.length - 1].exactCount = 1; }
    }
    return { chosen: chosen || raw[raw.length - 1], candidates };
  }
`;

/**
 * In-page capture script for the demonstration recorder (ADR-017). Injected with
 * `context.addInitScript`, so it runs at the start of every document (all frames).
 *
 * - Sends user actions to Node through the `__eutaRec` binding, in DOM order.
 * - Builds target candidates in priority order role+name → label → placeholder →
 *   testId → text → css, counting matches in the page (Playwright-like semantics:
 *   substring/case-insensitive, or exact when only the exact form is unique).
 * - SENSITIVE VALUES NEVER LEAVE THE PAGE: password fields, credential autocomplete
 *   fields and fields marked sensitive (selectors pulled from Node) send no value.
 * - Checkpoint mode: highlight under the pointer; the next click is swallowed in the
 *   capture phase (preventDefault + stopImmediatePropagation) and becomes a checkpoint.
 * - Sub-frames record nothing; they send one "unrecorded: iframe" marker on interaction.
 *
 * Kept as a plain string (no TS function + toString) so bundler helpers never leak in.
 */
export const CAPTURE_SCRIPT = String.raw`(() => {
  if (window.__eutaRecInstalled) return;
  Object.defineProperty(window, '__eutaRecInstalled', { value: true, enumerable: false });
  const send = (p) => { try { const b = window.__eutaRec; if (b) b(p); } catch (e) { /* binding gone */ } };

  if (window.top !== window) {
    let last = 0;
    const mark = () => { const t = Date.now(); if (t - last < 5000) return; last = t; send({ t: 'unrecorded', reason: 'iframe', url: location.href }); };
    window.addEventListener('pointerdown', mark, true);
    window.addEventListener('keydown', mark, true);
    return;
  }

  const docKey = Math.random().toString(36).slice(2, 10);
  const state = { paused: false, checkpoint: null, sensitive: [] };
  const ids = new WeakMap();
  let nextId = 0;
  const elKey = (el) => { let n = ids.get(el); if (!n) { n = ++nextId; ids.set(el, n); } return docKey + ':' + n; };
  const secretEls = new WeakSet();
  let lastKeyAt = 0;

  const isOverlay = (el) => !!(el && el.closest && el.closest('[data-euta-recorder]'));
  const allEls = () => Array.from(document.querySelectorAll('*')).filter((e) => !isOverlay(e));

  ${TARGET_HELPERS}
  // ---- fields ----
  const CRED_AC = ['current-password', 'new-password', 'one-time-code'];
  const TEXTLIKE = new Set(['', 'text', 'email', 'password', 'search', 'tel', 'url', 'number', 'date', 'datetime-local', 'month', 'time', 'week', 'color']);
  const typeOf = (el) => (el.getAttribute && el.getAttribute('type') || '').toLowerCase();
  function isTextEntry(el) {
    if (!el || el.nodeType !== 1) return false;
    if (el.tagName === 'TEXTAREA') return true;
    if (el.tagName === 'INPUT') return TEXTLIKE.has(typeOf(el));
    return el.isContentEditable === true;
  }
  function isSecret(el) {
    if (secretEls.has(el)) return true;
    let s = el.tagName === 'INPUT' && typeOf(el) === 'password';
    const ac = (el.getAttribute('autocomplete') || '').toLowerCase().split(/\s+/);
    if (ac.some((t) => CRED_AC.indexOf(t) >= 0 || t.indexOf('cc-') === 0)) s = true;
    if (!s) for (const sel of state.sensitive) { try { if (el.matches(sel)) { s = true; break; } } catch (e) { /* bad selector */ } }
    if (s) secretEls.add(el); // once secret, always secret (e.g. a "show password" toggle)
    return s;
  }
  function fieldOf(el) {
    const f = { tag: el.tagName.toLowerCase() };
    const ty = typeOf(el); if (ty) f.type = ty;
    if (el.getAttribute('name')) f.name = el.getAttribute('name');
    if (el.id) f.id = el.id;
    if (el.getAttribute('autocomplete')) f.autocomplete = el.getAttribute('autocomplete');
    const l = labelOf(el); if (l) f.label = l.slice(0, 80);
    const sels = [];
    if (el.id && /^[A-Za-z][\w-]*$/.test(el.id)) sels.push('#' + esc(el.id));
    if (f.name) sels.push(f.tag + '[name="' + f.name.replace(/"/g, '\\"') + '"]');
    sels.push(cssPath(el));
    f.selectors = sels;
    return f;
  }
  const base = () => ({ url: location.href, doc: docKey });

  // ---- interactive elements ----
  const ACTIONABLE = 'button, a[href], input, select, textarea, label, summary, option, [role=button], [role=link], [role=tab], [role=menuitem], [role=menuitemcheckbox], [role=menuitemradio], [role=checkbox], [role=radio], [role=option], [role=switch], [role=treeitem], [onclick], [contenteditable=""], [contenteditable=true], [tabindex]';
  function actionable(el) {
    const a = el.closest ? el.closest(ACTIONABLE) : null;
    if (a && a.tagName !== 'BODY') return { el: a, interactive: true };
    let cur = el; let i = 0;
    while (cur && cur.nodeType === 1 && cur.tagName !== 'BODY' && i++ < 5) {
      try { if (getComputedStyle(cur).cursor === 'pointer') return { el: cur, interactive: true }; } catch (e) { /* detached */ }
      cur = cur.parentElement;
    }
    return { el, interactive: false };
  }
  const elementOf = (t) => (t && t.nodeType === 1 ? t : t && t.parentElement) || null;

  // ---- overlay (checkpoint highlight, pause banner) ----
  let host = null, box = null, banner = null;
  const KIND_LABEL = { visible: '보임', hidden: '숨김', textEquals: '텍스트 같음', textContains: '텍스트 포함', url: '현재 주소', count: '개수' };
  function ensureOverlay() {
    if (host && host.isConnected) return;
    host = document.createElement('div');
    host.setAttribute('data-euta-recorder', '');
    host.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483647;';
    const root = host.attachShadow ? host.attachShadow({ mode: 'closed' }) : host;
    box = document.createElement('div');
    box.style.cssText = 'position:fixed;display:none;border:2px solid #e8590c;background:rgba(232,89,12,.12);border-radius:3px;pointer-events:none;';
    banner = document.createElement('div');
    banner.style.cssText = 'position:fixed;top:8px;left:50%;transform:translateX(-50%);display:none;padding:6px 12px;border-radius:6px;background:#e8590c;color:#fff;font:13px/1.4 -apple-system,Helvetica,Arial,sans-serif;box-shadow:0 2px 8px rgba(0,0,0,.25);pointer-events:none;';
    root.appendChild(box); root.appendChild(banner);
    (document.documentElement || document).appendChild(host);
  }
  function applyOverlay() {
    if (!document.documentElement) return;
    ensureOverlay();
    if (state.checkpoint) { banner.textContent = 'euta 확인 모드 · ' + (KIND_LABEL[state.checkpoint] || state.checkpoint) + ' — 확인할 요소를 클릭하세요 (Esc 취소)'; banner.style.display = 'block'; banner.style.background = '#e8590c'; }
    else if (state.paused) { banner.textContent = 'euta 녹화 일시정지'; banner.style.display = 'block'; banner.style.background = '#666'; box.style.display = 'none'; }
    else { banner.style.display = 'none'; box.style.display = 'none'; }
  }
  function highlight(el) {
    if (!state.checkpoint || !el || isOverlay(el)) return;
    ensureOverlay();
    const r = el.getBoundingClientRect();
    box.style.left = r.left - 2 + 'px'; box.style.top = r.top - 2 + 'px'; box.style.width = r.width + 4 + 'px'; box.style.height = r.height + 4 + 'px';
    box.style.display = 'block';
  }
  window.__eutaRecCtl = (s) => { Object.assign(state, s || {}); applyOverlay(); };
  try { const pull = window.__eutaRecState; if (pull) Promise.resolve(pull()).then((s) => window.__eutaRecCtl(s), () => {}); } catch (e) { /* no state binding */ }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', applyOverlay, { once: true });

  // ---- checkpoint ----
  function repeated(el) {
    let cur = el;
    while (cur && cur.parentElement && cur.tagName !== 'BODY') {
      const p = cur.parentElement;
      if (Array.from(p.children).filter((k) => k.tagName === cur.tagName).length > 1) return cur;
      cur = p;
    }
    return el;
  }
  function checkpointOf(el, kind) {
    if (kind === 'count') {
      const item = el.closest('tr') || repeated(el);
      const role = roleOf(item);
      let target, n;
      if (role && ROLE_OK.has(role) || role === 'row' || role === 'listitem') { target = { role }; n = allEls().filter((e) => roleOf(e) === role).length; }
      else {
        const cls = Array.from(item.classList).filter((c) => /^[A-Za-z][\w-]*$/.test(c)).slice(0, 2).map((c) => '.' + esc(c)).join('');
        const css = item.tagName.toLowerCase() + cls;
        target = { css }; n = document.querySelectorAll(css).length;
      }
      return { kind, value: n, target: { chosen: target, candidates: [{ target, count: n }] } };
    }
    const t = targetOf(el);
    if (kind === 'textEquals' || kind === 'textContains') return { kind, value: norm(el.innerText !== undefined ? el.innerText : el.textContent), target: t };
    return { kind, target: t };
  }
  const swallow = (e) => { if (!state.checkpoint) return false; e.preventDefault(); e.stopImmediatePropagation(); return true; };
  for (const type of ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'auxclick', 'contextmenu', 'dblclick', 'touchstart', 'touchend']) {
    window.addEventListener(type, (e) => {
      if (swallow(e)) return;
      if (type === 'dblclick' && !state.paused && e.isTrusted) {
        const el = elementOf(e.target); if (!el || isOverlay(el)) return;
        const a = actionable(el);
        send(Object.assign(base(), { t: 'dblclick', target: targetOf(a.el), el: elKey(a.el), interactive: a.interactive }));
      }
    }, { capture: true, passive: false });
  }
  window.addEventListener('mouseover', (e) => { if (state.checkpoint) highlight(elementOf(e.target)); }, true);

  // ---- clicks ----
  window.addEventListener('click', (e) => {
    const el = elementOf(e.target);
    if (!el || isOverlay(el)) return;
    if (state.checkpoint) {
      e.preventDefault(); e.stopImmediatePropagation();
      const kind = state.checkpoint;
      state.checkpoint = null; applyOverlay();
      send(Object.assign(base(), { t: 'checkpoint' }, checkpointOf(el, kind)));
      return;
    }
    if (state.paused || !e.isTrusted) return;
    if (e.detail === 0 && Date.now() - lastKeyAt < 300) return; // keyboard activation: the key press is recorded
    if (el.tagName === 'INPUT' && /^(checkbox|radio|file)$/.test(typeOf(el))) return; // recorded on change
    if (el.tagName === 'SELECT' || el.tagName === 'OPTION' || el.closest('select')) return;
    const lab = el.closest('label');
    if (lab && lab.control && lab.control.tagName === 'INPUT' && /^(checkbox|radio|file)$/.test(typeOf(lab.control))) return;
    const a = actionable(el);
    send(Object.assign(base(), { t: 'click', target: targetOf(a.el), el: elKey(a.el), interactive: a.interactive, textEntry: isTextEntry(a.el) }));
  }, true);

  // ---- input / change ----
  function fillPayload(el) {
    const p = Object.assign(base(), { t: 'fill', target: targetOf(el), el: elKey(el), field: fieldOf(el) });
    if (isSecret(el)) p.sensitive = true;
    else p.value = el.isContentEditable && el.tagName !== 'INPUT' && el.tagName !== 'TEXTAREA' ? el.innerText : el.value;
    return p;
  }
  window.addEventListener('input', (e) => {
    if (state.paused || state.checkpoint || !e.isTrusted) return;
    const el = elementOf(e.composedPath ? e.composedPath()[0] : e.target);
    if (el && isTextEntry(el) && !isOverlay(el)) send(fillPayload(el));
  }, true);
  window.addEventListener('change', (e) => {
    if (state.paused || state.checkpoint) return;
    const el = elementOf(e.target);
    if (!el || isOverlay(el)) return;
    if (el.tagName === 'SELECT') {
      const values = Array.from(el.selectedOptions).map((o) => norm(o.label));
      send(Object.assign(base(), { t: 'select', target: targetOf(el), el: elKey(el), values, field: fieldOf(el) }));
    } else if (el.tagName === 'INPUT' && (typeOf(el) === 'checkbox' || typeOf(el) === 'radio')) {
      send(Object.assign(base(), { t: el.checked ? 'check' : 'uncheck', target: targetOf(el), el: elKey(el), field: fieldOf(el) }));
    } else if (el.tagName === 'INPUT' && typeOf(el) === 'file') {
      send(Object.assign(base(), { t: 'upload', target: targetOf(el), el: elKey(el), files: Array.from(el.files || []).map((f) => f.name), field: fieldOf(el) }));
    } else if (isTextEntry(el)) {
      send(fillPayload(el));
    }
  }, true);

  // ---- keys ----
  const SKIP_COMBO = new Set(['a', 'c', 'v', 'x', 'z', 'y']); // clipboard / undo: replaying them would change values
  window.addEventListener('keydown', (e) => {
    lastKeyAt = Date.now();
    if (state.checkpoint) { if (e.key === 'Escape') { e.preventDefault(); e.stopImmediatePropagation(); state.checkpoint = null; applyOverlay(); send({ t: 'checkpoint-cancel' }); } return; }
    if (state.paused || !e.isTrusted || e.isComposing) return;
    const k = e.key;
    if (!k || /^(Shift|Control|Alt|Meta|CapsLock|Dead|Process|Unidentified)$/.test(k)) return;
    const mod = e.ctrlKey || e.metaKey || e.altKey;
    const special = k === 'Enter' || k === 'Tab' || k === 'Escape';
    if (!special && !mod) return;
    if (mod && !special && k.length === 1 && SKIP_COMBO.has(k.toLowerCase())) return;
    const parts = [];
    if (e.ctrlKey) parts.push('Control'); if (e.metaKey) parts.push('Meta'); if (e.altKey) parts.push('Alt'); if (e.shiftKey) parts.push('Shift');
    parts.push(k.length === 1 ? k : k);
    const p = Object.assign(base(), { t: 'press', key: parts.join('+') });
    const el = document.activeElement;
    if (el && el !== document.body && el !== document.documentElement && !isOverlay(el)) { p.target = targetOf(el); p.el = elKey(el); if (isTextEntry(el)) p.field = fieldOf(el); }
    send(p);
  }, true);

  // ---- scroll (top document only, debounced) ----
  let scrollTimer = 0;
  window.addEventListener('scroll', () => {
    if (state.paused) return;
    clearTimeout(scrollTimer);
    scrollTimer = setTimeout(() => {
      const se = document.scrollingElement || document.documentElement;
      const y = Math.round(window.scrollY);
      send(Object.assign(base(), { t: 'scroll', y, atTop: y <= 2, atBottom: Math.ceil(window.scrollY + window.innerHeight) >= se.scrollHeight - 2 }));
    }, 500);
  }, { capture: true, passive: true });
})();`;
