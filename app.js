(() => {
  'use strict';

  // ---------------- State ----------------
  let expr = '';
  let cursorPos = 0;
  let history = loadHistory();
  let selectedHistoryItem = null;
  // True right after a successful '=': the screen shows a result, so typing
  // a digit / comma / '(' starts a fresh expression, while an operator
  // continues the calculation from the result.
  let justEvaluated = false;

  const FONT_STEPS = [56, 50, 44, 38, 33, 28, 24];
  const OPERATORS = ['+', '−', '×', '÷'];

  // ---------------- DOM ----------------
  const displayWrap = document.getElementById('display-wrap');
  const display = document.getElementById('display');
  const exprLine = document.getElementById('expr-line');
  const exprBefore = document.getElementById('expr-before');
  const exprAfter = document.getElementById('expr-after');
  const previewLine = document.getElementById('preview-line');
  const keypad = document.getElementById('keypad');

  const historyPanel = document.getElementById('history-panel');
  const historyList = document.getElementById('history-list');
  const historyEmpty = document.getElementById('history-empty');
  const historyHeader = document.getElementById('history-panel-header');
  const historyClear = document.getElementById('history-clear');
  const historyClose = document.getElementById('history-close');

  const menuOverlay = document.getElementById('menu-overlay');
  const contextMenu = document.getElementById('context-menu');
  const contextMenuExpr = document.getElementById('context-menu-expr');

  // ---------------- Rendering ----------------
  function setExpr(newExpr, newCursor) {
    expr = newExpr;
    cursorPos = Math.max(0, Math.min(newExpr.length, newCursor));
    render();
  }

  // Numbers (integer + fraction, e.g. "66,99") must wrap as a whole:
  // break opportunities go only AFTER operators/parens, never inside digits.
  // A leading/unary minus stays glued to its number. The decimal comma is
  // never a break point. Parentheses are wrapped in a span so they can be
  // rendered as rounded SVG strokes (see .paren-glyph in style.css); the real
  // character stays inside, keeping text offsets intact for caret placement.
  function withBreaks(s) {
    return s
      .replace(/\(/g, '<span class="paren-glyph pg-open">(</span><wbr>')
      .replace(/([0-9)%])([+×÷−])/g, '$1$2<wbr>')
      .replace(/\)/g, '<span class="paren-glyph pg-close">)</span><wbr>');
  }

  function render() {
    exprBefore.innerHTML = withBreaks(expr.slice(0, cursorPos));
    exprAfter.innerHTML = withBreaks(expr.slice(cursorPos));
    updatePreview();
    fitFont();
  }

  function fitFont() {
    let chosen = FONT_STEPS[FONT_STEPS.length - 1];
    for (const size of FONT_STEPS) {
      exprLine.style.fontSize = size + 'px';
      // display.scrollHeight already includes both lines + its own padding,
      // so compare it directly with the visible height (+1px for subpixels).
      // hasSplitNumber() additionally forces shrinking while any number token
      // doesn't fit its line — numbers must move whole, not break mid-digits.
      if (display.scrollHeight <= display.clientHeight + 1 && !hasSplitNumber()) {
        chosen = size;
        break;
      }
    }
    exprLine.style.fontSize = chosen + 'px';
    requestAnimationFrame(() => {
      display.scrollTop = display.scrollHeight;
    });
  }

  function hasSplitNumber() {
    // Text runs are already split between tokens (<wbr> sits on element
    // boundaries), so a run occupying >1 line box means it wrapped
    // mid-number and the font must go one step smaller.
    const walker = document.createTreeWalker(exprLine, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) {
      if (!node.textContent) continue;
      const range = document.createRange();
      range.selectNodeContents(node);
      if (range.getClientRects().length > 1) return true;
    }
    return false;
  }

  function updatePreview() {
    const hasOp = /[+\-−×÷%(]/.test(expr);
    if (!hasOp) {
      previewLine.textContent = '';
      return;
    }
    const val = tryEvaluateForgiving(expr);
    if (val === null) {
      previewLine.textContent = '';
      return;
    }
    previewLine.textContent = '= ' + formatPretty(val);
  }

  function shakeError() {
    exprLine.classList.remove('error');
    void exprLine.offsetWidth;
    exprLine.classList.add('error');
    if (navigator.vibrate) navigator.vibrate(30);
  }

  // ---------------- Math engine ----------------
  function normalize(str) {
    return str
      .replace(/,/g, '.')
      .replace(/×/g, '*')
      .replace(/÷/g, '/')
      .replace(/−/g, '-');
  }

  function evaluate(str) {
    let i = 0;
    const peek = () => str[i];

    // Every parser returns { v, pct }. pct marks a bare percentage that has
    // not been combined with another value yet ("10%" -> 0.1). '+'/'-' use
    // that flag to take the percentage of the running value (200 + 10% ->
    // 220), while '×'/'÷' use the plain fraction (200 × 10% -> 20).
    function parseExpr() {
      let left = parseTerm();
      while (true) {
        const c = peek();
        if (c === '+' || c === '-') {
          i++;
          const right = parseTerm();
          const rhs = right.pct ? left.v * right.v : right.v;
          left = { v: c === '+' ? left.v + rhs : left.v - rhs, pct: false };
        } else break;
      }
      return left;
    }
    function parseTerm() {
      let left = parseFactor();
      while (true) {
        const c = peek();
        if (c === '*' || c === '/') {
          i++;
          const right = parseFactor();
          if (c === '/') {
            if (right.v === 0) throw new Error('div0');
            left = { v: left.v / right.v, pct: false };
          } else left = { v: left.v * right.v, pct: false };
        } else break;
      }
      return left;
    }
    function parseFactor() {
      const c = peek();
      if (c === '+') { i++; return parseFactor(); }
      if (c === '-') {
        i++;
        const f = parseFactor();
        return { v: -f.v, pct: f.pct };
      }
      if (c === '(') {
        i++;
        const v = parseExpr();
        if (peek() !== ')') throw new Error('paren');
        i++;
        // Keep pct through parentheses so 200 + (10%) behaves like 200 + 10%.
        return parsePercentSuffix(v);
      }
      return parseNumber();
    }
    function parsePercentSuffix(node) {
      if (peek() !== '%') return node;
      i++;
      return { v: node.v / 100, pct: true };
    }
    function parseNumber() {
      const start = i;
      while (i < str.length && /[0-9.]/.test(str[i])) i++;
      if (i === start) throw new Error('expected number');
      const numStr = str.slice(start, i);
      if ((numStr.match(/\./g) || []).length > 1) throw new Error('bad number');
      return parsePercentSuffix({ v: parseFloat(numStr), pct: false });
    }

    if (!str) throw new Error('empty');
    const result = parseExpr();
    if (i !== str.length) throw new Error('trailing chars');
    if (!isFinite(result.v)) throw new Error('not finite');
    return result.v;
  }

  function forgive(str) {
    let s = normalize(str);
    s = s.replace(/[+\-*/.]+$/, '');
    const open = (s.match(/\(/g) || []).length;
    const close = (s.match(/\)/g) || []).length;
    s += ')'.repeat(Math.max(0, open - close));
    return s;
  }

  function tryEvaluateForgiving(str) {
    try {
      const s = forgive(str);
      if (!s) return null;
      return evaluate(s);
    } catch (e) {
      return null;
    }
  }

  function formatPretty(val) {
    const rounded = parseFloat(val.toPrecision(12));
    if (Math.abs(rounded) >= 1e15 || (Math.abs(rounded) < 1e-9 && rounded !== 0)) {
      return rounded.toExponential(6).replace('.', ',');
    }
    return rounded.toLocaleString('ru-RU', { maximumFractionDigits: 10 });
  }

  function formatPlain(val) {
    const rounded = parseFloat(val.toPrecision(12));
    let s;
    if (Math.abs(rounded) >= 1e15 || (Math.abs(rounded) < 1e-9 && rounded !== 0)) {
      s = rounded.toExponential(6);
    } else {
      s = rounded.toString();
      if (s.includes('e')) {
        s = rounded.toFixed(10).replace(/0+$/, '').replace(/\.$/, '');
      }
    }
    return s.replace('.', ',');
  }

  // ---------------- Key handling ----------------
  // Very short haptic tick on every key press: 10 ms, the same length Chrome
  // uses for its own UI ticks. navigator.vibrate() is a no-op on desktop,
  // and in the APK it needs android.permission.VIBRATE — the CI build adds
  // it to the generated manifest (scripts/patch-android-manifest.js).
  // Longer distinct patterns stay: 30 ms on error, 20 ms on brackets hold.
  const KEY_TICK_MS = 10;

  function keyTick() {
    if (navigator.vibrate) navigator.vibrate(KEY_TICK_MS);
  }

  function pressKey(key) {
    if (key === 'clear') { justEvaluated = false; setExpr('', 0); return; }
    if (key === 'back') {
      justEvaluated = false;
      if (cursorPos > 0) setExpr(expr.slice(0, cursorPos - 1) + expr.slice(cursorPos), cursorPos - 1);
      return;
    }
    if (key === '=') { handleEquals(); return; }

    if (justEvaluated) {
      justEvaluated = false;
      // A new number or '(' after '=' starts over on a clean screen;
      // operators and ')' keep working with the displayed result.
      if (/[0-9]/.test(key) || key === ',' || key === '(') {
        setExpr('', 0);
      }
    }

    const before = expr.slice(0, cursorPos);
    const after = expr.slice(cursorPos);
    const lastChar = before.slice(-1);

    if (key === '%') {
      // Postfix operator: valid only right after a number or a closing
      // bracket. The evaluation context (additive vs multiplicative) is
      // resolved by the math engine.
      if (!lastChar || !/[0-9)]/.test(lastChar)) return;
      setExpr(before + '%' + after, cursorPos + 1);
      return;
    }

    if (key === ',') {
      if (lastChar === '%') return;
      const seg = before.split(/[+\-−×÷()%]/).pop();
      if (seg.includes(',')) return;
      const ins = seg === '' ? '0,' : ',';
      setExpr(before + ins + after, cursorPos + ins.length);
      return;
    }

    if (/[0-9]/.test(key)) {
      const ins = (lastChar === ')' || lastChar === '%') ? '×' + key : key;
      setExpr(before + ins + after, cursorPos + ins.length);
      return;
    }

    if (key === '(') {
      const ins = (lastChar && /[0-9,)%]/.test(lastChar)) ? '×(' : '(';
      setExpr(before + ins + after, cursorPos + ins.length);
      return;
    }

    if (key === ')') {
      const openCount = (before.match(/\(/g) || []).length;
      const closeCount = (before.match(/\)/g) || []).length;
      if (openCount <= closeCount) return;
      if (!lastChar || OPERATORS.includes(lastChar) || lastChar === '(') return;
      setExpr(before + ')' + after, cursorPos + 1);
      return;
    }

    if (OPERATORS.includes(key)) {
      if (!lastChar) {
        if (key === '−') setExpr(before + key + after, cursorPos + 1);
        return;
      }
      if (OPERATORS.includes(lastChar)) {
        if (key === '−' && lastChar !== '−') {
          setExpr(before + key + after, cursorPos + 1);
        } else {
          const nb = before.slice(0, -1) + key;
          setExpr(nb + after, nb.length);
        }
        return;
      }
      if (lastChar === '(') {
        if (key === '−') setExpr(before + key + after, cursorPos + 1);
        return;
      }
      setExpr(before + key + after, cursorPos + 1);
      return;
    }
  }

  function handleEquals() {
    if (!expr.trim()) return;
    const s = forgive(expr);
    try {
      const val = evaluate(s);
      const resultPretty = formatPretty(val);
      const resultPlain = formatPlain(val);
      addHistory(expr, resultPretty, resultPlain);
      setExpr(resultPlain, resultPlain.length);
      justEvaluated = true;
    } catch (e) {
      shakeError();
    }
  }

  // ---------------- Keypad taps (micro-swipe tolerant) ----------------
  // A fingertip usually rolls a few pixels during a tap. When the browser
  // reads that as the start of a pan/scroll it can swallow the click, so a
  // digit silently disappears. Instead, decide on pointerup ourselves and
  // allow a small slop radius. Synthetic clicks that follow a handled
  // pointerup are ignored, while keyboard activation (click detail 0) works.
  const KEY_TAP_SLOP_SQ = 18 * 18;
  let tapPointerId = null;
  let tapKey = null;
  let tapStartX = 0;
  let tapStartY = 0;
  let tapMoved = false;
  let tapClickGuardUntil = 0;

  function resetKeyTap() {
    tapPointerId = null;
    tapKey = null;
    tapMoved = false;
  }

  keypad.addEventListener('pointerdown', (e) => {
    if (e.button !== undefined && e.button !== 0) return;
    const btn = e.target.closest('.key');
    // The merged brackets key drives its own tap/hold pointer logic.
    if (!btn || btn.dataset.key === 'paren') return;
    if (tapPointerId !== null) return; // one active tap; ignore extra fingers
    tapPointerId = e.pointerId;
    tapKey = btn;
    tapStartX = e.clientX;
    tapStartY = e.clientY;
    tapMoved = false;
    // A new interaction invalidates a click guard left by a lost click.
    tapClickGuardUntil = 0;
    // Keep receiving moves/up even if the fingertip leaves the key (and
    // guarantee the state is reset rather than getting stuck).
    try { btn.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
  });

  keypad.addEventListener('pointermove', (e) => {
    if (e.pointerId !== tapPointerId) return;
    const dx = e.clientX - tapStartX;
    const dy = e.clientY - tapStartY;
    if (dx * dx + dy * dy > KEY_TAP_SLOP_SQ) tapMoved = true;
  });

  keypad.addEventListener('pointerup', (e) => {
    if (e.pointerId !== tapPointerId) return;
    const btn = tapKey;
    const moved = tapMoved;
    resetKeyTap();
    // The browser may still synthesize a click for this gesture (even when
    // the movement was over the slop and we ignored it). Block that click
    // for every pointer sequence; keyboard clicks have detail 0 and stay.
    tapClickGuardUntil = performance.now() + 1000;
    if (!btn || moved) return;
    keyTick();
    pressKey(btn.dataset.key);
  });

  function cancelKeyTap(e) {
    if (e.pointerId === undefined || e.pointerId === tapPointerId) resetKeyTap();
  }
  keypad.addEventListener('pointercancel', cancelKeyTap);
  keypad.addEventListener('lostpointercapture', cancelKeyTap);
  // Safety net for a pointer released outside the keypad/window, so a lost
  // tap can never leave the pad stuck waiting for pointerup.
  window.addEventListener('pointerup', cancelKeyTap);
  window.addEventListener('pointercancel', cancelKeyTap);
  window.addEventListener('blur', resetKeyTap);

  keypad.addEventListener('click', (e) => {
    const btn = e.target.closest('.key');
    if (!btn) return;
    // The merged brackets key is driven entirely by pointer events
    // (tap -> '(', hold -> ')'), so the generic handler must skip it.
    if (btn.dataset.key === 'paren') return;
    // Ignore the synthetic pointer click that follows a pointerup we
    // already processed (or intentionally ignored after a big move).
    if (e.detail > 0 && performance.now() < tapClickGuardUntil) {
      tapClickGuardUntil = 0;
      return;
    }
    keyTick();
    pressKey(btn.dataset.key);
  });

  // ---------------- Merged brackets key: tap '(' / hold ')' ----------------
  // The key is not routed through the click handler above: pointer events
  // decide between a short tap (inserts an opening bracket) and a hold of
  // >= 420ms (inserts a closing bracket), with a vibration on the hold.
  const parenKey = keypad.querySelector('.key-paren');
  const PAREN_HOLD_MS = 420;
  let parenHoldTimer = null;
  let parenLongFired = false;
  let parenActivePointer = null;

  parenKey.addEventListener('pointerdown', (e) => {
    if (e.button !== undefined && e.button !== 0) return;
    if (parenHoldTimer !== null || parenActivePointer !== null) return;
    e.preventDefault();
    keyTick();
    parenKey.setPointerCapture(e.pointerId);
    parenActivePointer = e.pointerId;
    parenLongFired = false;
    parenKey.classList.add('holding');
    parenHoldTimer = setTimeout(() => {
      parenHoldTimer = null;
      pressKey(')');
      if (navigator.vibrate) navigator.vibrate(20);
      parenLongFired = true;
    }, PAREN_HOLD_MS);
  });

  parenKey.addEventListener('pointerup', (e) => {
    if (e.pointerId !== parenActivePointer) return;
    parenActivePointer = null;
    if (parenHoldTimer) clearTimeout(parenHoldTimer);
    parenHoldTimer = null;
    parenKey.classList.remove('holding');
    if (!parenLongFired) pressKey('(');
    parenLongFired = false;
  });

  parenKey.addEventListener('pointercancel', () => {
    parenActivePointer = null;
    if (parenHoldTimer) clearTimeout(parenHoldTimer);
    parenHoldTimer = null;
    parenKey.classList.remove('holding');
    parenLongFired = false;
  });

  // Android WebView shows a context menu on long-press — suppress it.
  parenKey.addEventListener('contextmenu', (e) => {
    e.preventDefault();
  });

  // ---------------- Cursor placement by tap ----------------
  display.addEventListener('click', (e) => {
    if (historyPanel.classList.contains('open')) return;
    placeCursorAt(e.clientX, e.clientY);
  });

  function placeCursorAt(x, y) {
    let node = null, offset = 0;
    if (document.caretRangeFromPoint) {
      const range = document.caretRangeFromPoint(x, y);
      if (!range) return;
      node = range.startContainer;
      offset = range.startOffset;
    } else if (document.caretPositionFromPoint) {
      const pos = document.caretPositionFromPoint(x, y);
      if (!pos) return;
      node = pos.offsetNode;
      offset = pos.offset;
    } else {
      return;
    }
    let newPos = null;
    if (exprBefore.contains(node)) newPos = offset;
    else if (exprAfter.contains(node)) newPos = exprBefore.textContent.length + offset;
    else return;
    cursorPos = Math.max(0, Math.min(expr.length, newPos));
    render();
  }

  // ---------------- History storage ----------------
  function loadHistory() {
    try {
      const raw = localStorage.getItem('calc_history_v1');
      return raw ? JSON.parse(raw) : [];
    } catch (e) {
      return [];
    }
  }

  function saveHistory() {
    try {
      localStorage.setItem('calc_history_v1', JSON.stringify(history.slice(-300)));
    } catch (e) { /* storage unavailable, continue silently */ }
  }

  function addHistory(rawExpr, resultPretty, resultPlain) {
    history.push({ expr: rawExpr, resultPretty, resultPlain, time: Date.now() });
    saveHistory();
  }

  function formatTime(ms) {
    const d = new Date(ms);
    const now = new Date();
    const sameDay = d.toDateString() === now.toDateString();
    if (sameDay) {
      return d.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
    }
    return d.toLocaleDateString('ru-RU', { day: '2-digit', month: '2-digit' }) +
      ', ' + d.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
  }

  function renderHistoryList() {
    historyPanel.classList.toggle('empty', history.length === 0);
    historyClear.disabled = history.length === 0;
    historyList.innerHTML = '';
    for (let idx = history.length - 1; idx >= 0; idx--) {
      const item = history[idx];
      const row = document.createElement('div');
      row.className = 'history-row';
      row.dataset.idx = String(idx);
      row.innerHTML =
        '<div class="h-expr"></div>' +
        '<div class="h-result"></div>' +
        '<div class="h-time"></div>';
      row.querySelector('.h-expr').textContent = item.expr + ' =';
      row.querySelector('.h-result').textContent = item.resultPretty;
      row.querySelector('.h-time').textContent = formatTime(item.time);
      historyList.appendChild(row);
    }
  }

  historyList.addEventListener('click', (e) => {
    const row = e.target.closest('.history-row');
    if (!row) return;
    selectedHistoryItem = history[parseInt(row.dataset.idx, 10)];
    openContextMenu();
  });

  // ---------------- History panel open/close ----------------
  // In a browser, opening pushes a history entry so the system Back
  // button/gesture closes the panel. In the Android shell the hardware back
  // is intercepted by the App plugin (see below), while closeHistory's
  // back() call keeps the WebView history balanced there as well.
  let historyPushed = false;
  function openHistory() {
    renderHistoryList();
    historyPanel.classList.add('open');
    historyPanel.setAttribute('aria-hidden', 'false');
    // Newest entry is first — pin to top so it's visible immediately.
    historyList.scrollTop = 0;
    if (!historyPushed) {
      try { window.history.pushState({ calcHistory: true }, ''); historyPushed = true; } catch (e) { /* ignore: file:// etc. */ }
    }
  }
  function closeHistory() {
    if (!historyPanel.classList.contains('open')) return;
    historyPanel.classList.remove('open');
    historyPanel.setAttribute('aria-hidden', 'true');
    if (historyPushed) {
      historyPushed = false;
      try { window.history.back(); } catch (e) { /* ignore */ }
    }
  }
  window.addEventListener('popstate', () => {
    if (!historyPanel.classList.contains('open')) return;
    historyPushed = false; // the back press already popped our entry
    closeContextMenu();
    historyPanel.classList.remove('open');
    historyPanel.setAttribute('aria-hidden', 'true');
  });
  historyClose.addEventListener('click', closeHistory);

  function clearHistory() {
    if (history.length === 0) return;
    history = [];
    saveHistory();
    // Re-render first so the panel shows its empty state while it slides
    // away, then close it — clearing is always followed by hiding history.
    renderHistoryList();
    closeHistory();
  }
  historyClear.addEventListener('click', clearHistory);

  // ---------------- System back in the Android shell ----------------
  // The hardware/gesture Back is handled natively by the App plugin's
  // OnBackPressedCallback, not by WebView history. The plugin's JS proxy is
  // not bundled here, so talk to the Capacitor native bridge directly.
  // Back closes an open history panel; a press with the panel already closed
  // backgrounds the app (minimizeApp) instead of leaving the panel dangling
  // when the activity is restored.
  const nativeBridge = window.Capacitor;
  const hasNativeBridge = !!nativeBridge &&
    typeof nativeBridge.isNativePlatform === 'function' &&
    nativeBridge.isNativePlatform() &&
    typeof nativeBridge.nativeCallback === 'function' &&
    typeof nativeBridge.nativePromise === 'function';

  function handleNativeBack() {
    if (historyPanel.classList.contains('open')) {
      closeContextMenu();
      closeHistory();
      return;
    }
    nativeBridge.nativePromise('App', 'minimizeApp', {}).catch(() => {});
  }

  if (hasNativeBridge) {
    nativeBridge.nativeCallback('App', 'addListener', { eventName: 'backButton' }, handleNativeBack);
  }

  // ---------------- Context menu ----------------
  function openContextMenu() {
    if (!selectedHistoryItem) return;
    contextMenuExpr.textContent = selectedHistoryItem.expr + ' = ' + selectedHistoryItem.resultPretty;
    menuOverlay.classList.add('open');
    contextMenu.classList.add('open');
  }
  function closeContextMenu() {
    menuOverlay.classList.remove('open');
    contextMenu.classList.remove('open');
    selectedHistoryItem = null;
  }
  menuOverlay.addEventListener('click', closeContextMenu);
  contextMenu.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-action]');
    if (!btn || !selectedHistoryItem) return;
    if (btn.dataset.action === 'op') {
      setExpr(selectedHistoryItem.expr, selectedHistoryItem.expr.length);
      justEvaluated = false;
    } else {
      setExpr(selectedHistoryItem.resultPlain, selectedHistoryItem.resultPlain.length);
      justEvaluated = true;
    }
    closeContextMenu();
    closeHistory();
  });

  // ---------------- Gestures: swipe down on display to open history ----------------
  let touchStartY = null, touchStartX = null, pulling = false, pullDist = 0;

  displayWrap.addEventListener('touchstart', (e) => {
    if (e.touches.length !== 1 || historyPanel.classList.contains('open')) return;
    touchStartY = e.touches[0].clientY;
    touchStartX = e.touches[0].clientX;
    pulling = false;
  }, { passive: true });

  displayWrap.addEventListener('touchmove', (e) => {
    if (touchStartY === null) return;
    const dy = e.touches[0].clientY - touchStartY;
    const dx = e.touches[0].clientX - touchStartX;
    if (!pulling) {
      if (display.scrollTop <= 0 && dy > 8 && Math.abs(dy) > Math.abs(dx) * 1.4) {
        pulling = true;
      } else if (Math.abs(dx) > Math.abs(dy) || dy < -8 || display.scrollTop > 0) {
        touchStartY = null;
        return;
      } else {
        return;
      }
    }
    e.preventDefault();
    pullDist = Math.max(0, Math.min(dy, window.innerHeight));
    if (pullDist > 0 && !historyPanel.classList.contains('open')) {
      renderHistoryList();
      historyPanel.classList.add('dragging');
      historyPanel.style.transform = `translateY(calc(-100% + ${pullDist}px))`;
    }
  }, { passive: false });

  function endPull() {
    if (pulling) {
      historyPanel.classList.remove('dragging');
      historyPanel.style.transform = '';
      if (pullDist > 120) openHistory();
    }
    touchStartY = null;
    pulling = false;
    pullDist = 0;
  }
  displayWrap.addEventListener('touchend', endPull);
  displayWrap.addEventListener('touchcancel', endPull);

  // ---------------- Gesture: swipe up to close history ----------------
  // Shared by the header, the scrollable list (only when it is at the very
  // top) and the empty state, so a panel with no saved calculations can be
  // dismissed with the same upward swipe as a filled one.
  let closeStartY = null, closePulling = false, closeDist = 0;

  function startClosePull(e) {
    if (e.touches.length !== 1) return;
    closeStartY = e.touches[0].clientY;
    closePulling = false;
  }
  function moveClosePull(e, requireListTop) {
    if (closeStartY === null || e.touches.length !== 1) return;
    if (requireListTop && historyList.scrollTop > 0) { closeStartY = null; return; }
    const dy = e.touches[0].clientY - closeStartY;
    if (dy < -6) {
      closePulling = true;
      e.preventDefault();
      closeDist = Math.min(-dy, window.innerHeight);
      historyPanel.classList.add('dragging');
      historyPanel.style.transform = `translateY(${-closeDist}px)`;
    }
  }
  function endClosePull() {
    if (closePulling) {
      historyPanel.classList.remove('dragging');
      historyPanel.style.transform = '';
      if (closeDist > 80) closeHistory();
    }
    closeStartY = null;
    closePulling = false;
    closeDist = 0;
  }

  function bindCloseSwipe(el, requireListTop) {
    el.addEventListener('touchstart', startClosePull, { passive: true });
    el.addEventListener('touchmove', (e) => moveClosePull(e, requireListTop), { passive: false });
    el.addEventListener('touchend', endClosePull);
    el.addEventListener('touchcancel', endClosePull);
  }

  bindCloseSwipe(historyHeader, false);
  // The list must stay scrollable: only start the close drag from its top.
  bindCloseSwipe(historyList, true);
  bindCloseSwipe(historyEmpty, false);

  // ---------------- Keyboard support (for desktop/testing) ----------------
  window.addEventListener('keydown', (e) => {
    if (historyPanel.classList.contains('open') || contextMenu.classList.contains('open')) {
      if (e.key === 'Escape') { closeContextMenu(); closeHistory(); }
      return;
    }
    const map = { '*': '×', '/': '÷', '-': '−', '.': ',' };
    if (/[0-9]/.test(e.key)) pressKey(e.key);
    else if (map[e.key]) pressKey(map[e.key]);
    else if (['+', '(', ')', ',', '%'].includes(e.key)) pressKey(e.key);
    else if (e.key === 'Enter' || e.key === '=') pressKey('=');
    else if (e.key === 'Backspace') pressKey('back');
    else if (e.key === 'Escape') pressKey('clear');
    else if (e.key === 'ArrowLeft') setExpr(expr, cursorPos - 1);
    else if (e.key === 'ArrowRight') setExpr(expr, cursorPos + 1);
  });

  // ---------------- Init ----------------
  window.addEventListener('resize', fitFont);
  render();
})();
