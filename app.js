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
  const exprContent = document.getElementById('expr-content');
  const caret = document.getElementById('caret');
  const caretHandle = document.getElementById('caret-handle');
  const loupe = document.getElementById('loupe');
  const loupeBefore = document.getElementById('loupe-before');
  const loupeAfter = document.getElementById('loupe-after');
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

  // Capacitor's native runtime is injected only in the Android shell; the
  // browser PWA falls back to web APIs.
  const nativeBridge = window.Capacitor;
  const hasNativeBridge = !!nativeBridge &&
    typeof nativeBridge.isNativePlatform === 'function' &&
    nativeBridge.isNativePlatform() &&
    typeof nativeBridge.nativeCallback === 'function' &&
    typeof nativeBridge.nativePromise === 'function';

  // ---------------- Rendering ----------------
  let charEls = [];
  let lastCaretTop = null;
  let lastCaretLeft = null;
  let lastCaretHeight = 0;

  function setExpr(newExpr, newCursor) {
    expr = newExpr;
    cursorPos = Math.max(0, Math.min(newExpr.length, newCursor));
    render();
  }

  // Cursor-only movement: no text re-render, no font re-measure, no reflow.
  function moveCursor(newPos) {
    cursorPos = Math.max(0, Math.min(expr.length, newPos));
    positionCaretForIndex(cursorPos);
  }

  function escapeChar(ch) {
    if (ch === '&') return '&amp;';
    if (ch === '<') return '&lt;';
    if (ch === '>') return '&gt;';
    return ch;
  }

  // Every character gets its own inline span. This lets the caret overlay
  // map taps/drags to an exact character boundary without splitting the text
  // at the cursor (the old inline caret changed line wrapping whenever it
  // moved, which made the digits jump between lines).
  function buildExprHTML(s) {
    let html = '';
    for (let i = 0; i < s.length; i++) {
      const ch = s[i];
      if (ch === '(') {
        html += '<span class="expr-ch paren-glyph pg-open" data-i="' + i + '">(</span>';
      } else if (ch === ')') {
        html += '<span class="expr-ch paren-glyph pg-close" data-i="' + i + '">)</span>';
      } else {
        html += '<span class="expr-ch" data-i="' + i + '">' + escapeChar(ch) + '</span>';
      }
      // Break only between tokens: after parentheses and after an operator
      // that follows a number/percent/close-paren. Numbers stay intact.
      if (ch === '(' || ch === ')' ||
          ((ch === '+' || ch === '×' || ch === '÷' || ch === '−') &&
           i > 0 && /[0-9)%]/.test(s[i - 1]))) {
        html += '<wbr>';
      }
    }
    return html;
  }

  function render() {
    exprContent.innerHTML = buildExprHTML(expr);
    charEls = Array.from(exprContent.querySelectorAll('.expr-ch'));
    updatePreview();
    fitFont();
    positionCaretForIndex(cursorPos);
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
    // A number token is a run of digits/commas. It is split when its chars
    // land on different visual lines. (A Range over the per-char spans would
    // return several rects even on one line, so compare line indices instead.)
    const metrics = getLineMetrics();
    let runStart = -1;
    for (let i = 0; i <= expr.length; i++) {
      const isNum = i < expr.length && /[0-9,]/.test(expr[i]);
      if (isNum) {
        if (runStart < 0) runStart = i;
        continue;
      }
      if (runStart >= 0) {
        const start = runStart;
        const end = i - 1;
        runStart = -1;
        let line = null;
        for (let j = start; j <= end; j++) {
          const el = charEls[j];
          if (!el) continue;
          const r = el.getBoundingClientRect();
          const center = (r.top + r.bottom) / 2;
          const li = Math.floor((center - metrics.rect.top) / metrics.lineHeight);
          if (line === null) line = li;
          else if (li !== line) return true;
        }
      }
    }
    return false;
  }

  // ---------------- Caret geometry ----------------
  // The caret is an overlay positioned from character rects, never part of
  // the text flow. Line bands come from the expression's line-height, so a
  // tap lands on the visually tapped line rather than some previous line.
  function getLineMetrics() {
    const rect = exprLine.getBoundingClientRect();
    const lineHeight = parseFloat(getComputedStyle(exprLine).lineHeight) || rect.height || 1;
    const lineCount = Math.max(1, Math.round(rect.height / lineHeight));
    return { rect, lineHeight, lineCount };
  }

  function setCaretPosition(x, y, h) {
    caret.style.left = x + 'px';
    caret.style.top = y + 'px';
    caret.style.setProperty('--caret-h', h + 'px');
    lastCaretLeft = x;
    lastCaretTop = y;
    lastCaretHeight = h;
  }

  function charBoundary(index, side) {
    const el = side === 'before' ? charEls[index] : charEls[index - 1];
    if (!el) return null;
    const rects = el.getClientRects();
    if (!rects.length) return null;
    const r = side === 'before' ? rects[0] : rects[rects.length - 1];
    const wrapRect = displayWrap.getBoundingClientRect();
    const metrics = getLineMetrics();
    const center = (r.top + r.bottom) / 2;
    let line = Math.floor((center - metrics.rect.top) / metrics.lineHeight);
    line = Math.max(0, Math.min(metrics.lineCount - 1, line));
    const top = metrics.rect.top + line * metrics.lineHeight;
    return {
      x: (side === 'before' ? r.left : r.right) - wrapRect.left,
      y: top - wrapRect.top,
      h: metrics.lineHeight
    };
  }

  function positionCaretForIndex(index) {
    index = Math.max(0, Math.min(expr.length, index));
    const metrics = getLineMetrics();
    const wrapRect = displayWrap.getBoundingClientRect();
    if (!expr.length || !charEls.length) {
      // Empty input: the line is right-aligned, so the caret sits at its end.
      setCaretPosition(
        metrics.rect.right - wrapRect.left - 1,
        metrics.rect.top - wrapRect.top,
        metrics.lineHeight
      );
      return;
    }
    const before = index < expr.length ? charBoundary(index, 'before') : null;
    const after = index > 0 ? charBoundary(index, 'after') : null;
    let chosen = before || after;
    if (before && after) {
      // At a line break both positions are valid; stay close to the previous
      // visual caret instead of jumping to the other line.
      if (lastCaretTop === null ||
          Math.abs(before.y - lastCaretTop) <= Math.abs(after.y - lastCaretTop)) {
        chosen = before;
      } else {
        chosen = after;
      }
    }
    if (!chosen) {
      setCaretPosition(
        metrics.rect.right - wrapRect.left - 1,
        metrics.rect.top - wrapRect.top,
        metrics.lineHeight
      );
      return;
    }
    setCaretPosition(chosen.x, chosen.y, chosen.h);
  }

  function getLineChars(lineIndex) {
    const metrics = getLineMetrics();
    const wrapRect = displayWrap.getBoundingClientRect();
    const chars = [];
    for (let i = 0; i < charEls.length; i++) {
      const rects = charEls[i].getClientRects();
      for (const r of rects) {
        const center = (r.top + r.bottom) / 2;
        let line = Math.floor((center - metrics.rect.top) / metrics.lineHeight);
        line = Math.max(0, Math.min(metrics.lineCount - 1, line));
        if (line !== lineIndex) continue;
        chars.push({
          i,
          left: r.left - wrapRect.left,
          right: r.right - wrapRect.left
        });
      }
    }
    chars.sort((a, b) => a.left - b.left);
    return chars;
  }

  function placeCursorAt(x, y, fromDrag = false) {
    const metrics = getLineMetrics();
    const wrapRect = displayWrap.getBoundingClientRect();
    // The preview line and the empty area above the expression are not
    // editable; a tap there leaves the caret where it is.
    if (!fromDrag && (y < metrics.rect.top - 4 || y > metrics.rect.bottom + 4)) return;
    const localY = y - metrics.rect.top;
    let line = Math.floor(localY / metrics.lineHeight);
    line = Math.max(0, Math.min(metrics.lineCount - 1, line));
    const chars = getLineChars(line);
    if (!chars.length) {
      cursorPos = expr.length ? cursorPos : 0;
      positionCaretForIndex(cursorPos);
      if (fromDrag) updateLoupe();
      return;
    }
    const localX = x - wrapRect.left;
    let chosen;
    if (localX <= chars[0].left) {
      chosen = { x: chars[0].left, index: chars[0].i };
    } else if (localX >= chars[chars.length - 1].right) {
      const last = chars[chars.length - 1];
      chosen = { x: last.right, index: last.i + 1 };
    } else {
      let best = null;
      for (const c of chars) {
        const dl = Math.abs(localX - c.left);
        if (!best || dl < best.d) best = { d: dl, x: c.left, index: c.i };
        const dr = Math.abs(localX - c.right);
        if (!best || dr < best.d) best = { d: dr, x: c.right, index: c.i + 1 };
      }
      chosen = best;
    }
    cursorPos = Math.max(0, Math.min(expr.length, chosen.index));
    const caretTop = metrics.rect.top + line * metrics.lineHeight - wrapRect.top;
    setCaretPosition(chosen.x, caretTop, metrics.lineHeight);
    if (fromDrag) updateLoupe();
  }

  function updateLoupe() {
    if (!caretDragging) return;
    const count = 3;
    loupeBefore.textContent = expr.slice(Math.max(0, cursorPos - count), cursorPos);
    loupeAfter.textContent = expr.slice(cursorPos, Math.min(expr.length, cursorPos + count));
    loupe.classList.add('show');
    const wrapRect = displayWrap.getBoundingClientRect();
    const lw = loupe.offsetWidth;
    const lh = loupe.offsetHeight;
    let left = lastCaretLeft - lw / 2;
    left = Math.max(8, Math.min(wrapRect.width - lw - 8, left));
    // Prefer above the caret, but on short screens fall back to below the
    // active line so the loupe never covers the line being edited.
    const aboveTop = lastCaretTop - lh - 12;
    const belowTop = lastCaretTop + lastCaretHeight + 12;
    let top;
    if (aboveTop >= 8) {
      top = aboveTop;
    } else if (belowTop + lh <= wrapRect.height - 8) {
      top = belowTop;
    } else {
      top = Math.max(8, Math.min(wrapRect.height - lh - 8, aboveTop));
    }
    loupe.style.left = left + 'px';
    loupe.style.top = top + 'px';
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
  // Haptic tick on every key press. In the Android shell the native Haptics
  // plugin's short LIGHT impact is used: the system haptics stack produces
  // a crisper, less motor-heavy tick than a one-shot vibration. Browsers
  // fall back to navigator.vibrate(10) (a no-op on desktop; in the APK the
  // CI build adds android.permission.VIBRATE for this fallback).
  const KEY_TICK_MS = 10;

  function keyTick() {
    if (hasNativeBridge) {
      nativeBridge.nativePromise('Haptics', 'impact', { style: 'LIGHT' })
        .catch(() => { if (navigator.vibrate) navigator.vibrate(KEY_TICK_MS); });
      return;
    }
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

  // ---------------- Keypad taps ----------------
  // A key fires on the initial touch (pointerdown), like the stock Android
  // calculator: the haptic tick and the symbol happen immediately, and
  // sliding the finger afterwards never presses another key. Only a new
  // touch after lifting counts again. This also removes missed taps caused
  // by the browser treating tiny finger movement as a click-canceling pan.
  let activeKeyPointer = null;
  let tapClickGuardUntil = 0;

  function guardPointerClick() {
    tapClickGuardUntil = performance.now() + 1000;
  }

  keypad.addEventListener('pointerdown', (e) => {
    if (e.button !== undefined && e.button !== 0) return;
    // Any pointer gesture on the pad will also emit a click; the press is
    // already handled here, so remember to ignore that synthetic click.
    guardPointerClick();
    const btn = e.target.closest('.key');
    // The merged brackets key drives its own tap/hold pointer logic.
    if (!btn || btn.dataset.key === 'paren') return;
    if (activeKeyPointer !== null) return; // a finger is already down
    activeKeyPointer = e.pointerId;
    // Keep receiving the up event if the finger slides off the key.
    try { btn.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
    // Haptic first, then the digit: the tick should lead the visual update.
    keyTick();
    pressKey(btn.dataset.key);
  });

  function endKeyPress(e) {
    guardPointerClick();
    if (e.pointerId === undefined || e.pointerId === activeKeyPointer) {
      activeKeyPointer = null;
    }
  }
  keypad.addEventListener('pointerup', endKeyPress);
  keypad.addEventListener('pointercancel', endKeyPress);
  keypad.addEventListener('lostpointercapture', endKeyPress);
  // Safety net for a pointer released outside the keypad/window, so the
  // pad can always accept the next touch.
  window.addEventListener('pointerup', endKeyPress);
  window.addEventListener('pointercancel', endKeyPress);
  window.addEventListener('blur', () => { activeKeyPointer = null; });

  keypad.addEventListener('click', (e) => {
    const btn = e.target.closest('.key');
    if (!btn) return;
    // The merged brackets key is driven entirely by pointer events
    // (tap -> '(', hold -> ')'), so the generic handler must skip it.
    if (btn.dataset.key === 'paren') return;
    // Ignore the synthetic click that follows a pointer gesture. A click
    // with detail 0 comes from the keyboard and is still processed.
    if (e.detail > 0 && performance.now() < tapClickGuardUntil) return;
    keyTick();
    pressKey(btn.dataset.key);
  });

  // ---------------- Merged brackets key: tap '(' / hold ')' ----------------
  // The key is not routed through the generic tap handler above: pointer
  // events decide between a short tap (inserts an opening bracket) and a
  // hold of >= 420ms (inserts a closing bracket) with a haptic tick.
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
      keyTick();
      pressKey(')');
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

  // ---------------- Cursor placement and dragging ----------------
  let caretDragging = false;
  let caretDragPointer = null;
  let displayTap = null;
  let displayClickGuardUntil = 0;
  const DISPLAY_TAP_SLOP_SQ = 14 * 14;

  // Taps are resolved on pointerup with a small slop, so a click swallowed
  // by a tiny finger movement cannot lose the placement. The synthetic click
  // that follows is ignored.
  display.addEventListener('pointerdown', (e) => {
    if (e.button !== undefined && e.button !== 0) return;
    if (caretDragging || displayTap !== null) return;
    displayClickGuardUntil = performance.now() + 1000;
    displayTap = { id: e.pointerId, x: e.clientX, y: e.clientY, moved: false };
  });

  display.addEventListener('pointermove', (e) => {
    if (!displayTap || e.pointerId !== displayTap.id) return;
    const dx = e.clientX - displayTap.x;
    const dy = e.clientY - displayTap.y;
    if (dx * dx + dy * dy > DISPLAY_TAP_SLOP_SQ) displayTap.moved = true;
  });

  function endDisplayTap(e) {
    if (!displayTap || e.pointerId !== displayTap.id) return;
    const tap = displayTap;
    displayTap = null;
    displayClickGuardUntil = performance.now() + 1000;
    if (tap.moved || caretDragging) return;
    if (historyPanel.classList.contains('open')) return;
    placeCursorAt(tap.x, tap.y);
  }
  display.addEventListener('pointerup', endDisplayTap);
  display.addEventListener('pointercancel', () => { displayTap = null; });
  window.addEventListener('pointerup', (e) => {
    if (displayTap && e.pointerId === displayTap.id) displayTap = null;
  });
  window.addEventListener('pointercancel', () => { displayTap = null; });

  // Click fallback for keyboard/assistive activation (and browsers without
  // PointerEvent); pointer-generated clicks were handled above.
  display.addEventListener('click', (e) => {
    if (historyPanel.classList.contains('open')) return;
    if (e.detail > 0 && performance.now() < displayClickGuardUntil) return;
    placeCursorAt(e.clientX, e.clientY);
  });

  // Green ball handle: drag it to move the insertion point. Movement snaps
  // to character boundaries left/right and to the line under the finger
  // up/down; the loupe above shows the surrounding digits.
  caretHandle.addEventListener('pointerdown', (e) => {
    if (e.button !== undefined && e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    if (caretDragPointer !== null) return;
    caretDragging = true;
    caretDragPointer = e.pointerId;
    caret.classList.add('dragging');
    try { caretHandle.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
    updateLoupe();
  });

  caretHandle.addEventListener('pointermove', (e) => {
    if (!caretDragging || e.pointerId !== caretDragPointer) return;
    e.preventDefault();
    // The ball sits on the line's bottom edge. Shift the sample point up by
    // half a line so a horizontal drag stays on the same line; moving the
    // ball onto a neighbouring line still switches lines naturally.
    const lineHeight = lastCaretHeight || getLineMetrics().lineHeight;
    placeCursorAt(e.clientX, e.clientY - lineHeight / 2, true);
  });

  function endCaretDrag(e) {
    if (!caretDragging || e.pointerId !== caretDragPointer) return;
    caretDragging = false;
    caretDragPointer = null;
    caret.classList.remove('dragging');
    loupe.classList.remove('show');
  }
  caretHandle.addEventListener('pointerup', endCaretDrag);
  caretHandle.addEventListener('pointercancel', endCaretDrag);
  caretHandle.addEventListener('lostpointercapture', endCaretDrag);
  window.addEventListener('pointerup', (e) => {
    if (caretDragging && e.pointerId === caretDragPointer) endCaretDrag(e);
  });
  window.addEventListener('pointercancel', (e) => {
    if (caretDragging && e.pointerId === caretDragPointer) endCaretDrag(e);
  });
  // Keep caret drags away from the display's pull-to-open-history gesture.
  caretHandle.addEventListener('touchstart', (e) => { e.stopPropagation(); }, { passive: false });
  caretHandle.addEventListener('touchmove', (e) => { e.stopPropagation(); }, { passive: false });
  caretHandle.addEventListener('click', (e) => { e.stopPropagation(); });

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
    if (caretDragging) return;
    if (e.touches.length !== 1 || historyPanel.classList.contains('open')) return;
    touchStartY = e.touches[0].clientY;
    touchStartX = e.touches[0].clientX;
    pulling = false;
  }, { passive: true });

  displayWrap.addEventListener('touchmove', (e) => {
    if (caretDragging) return;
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
    else if (e.key === 'ArrowLeft') moveCursor(cursorPos - 1);
    else if (e.key === 'ArrowRight') moveCursor(cursorPos + 1);
  });

  // ---------------- Init ----------------
  display.addEventListener('scroll', () => {
    positionCaretForIndex(cursorPos);
    if (caretDragging) updateLoupe();
  }, { passive: true });
  window.addEventListener('resize', () => {
    fitFont();
    positionCaretForIndex(cursorPos);
    if (caretDragging) updateLoupe();
  });
  if (document.fonts && document.fonts.ready) {
    document.fonts.ready.then(() => {
      fitFont();
      positionCaretForIndex(cursorPos);
    });
  }
  render();
})();
