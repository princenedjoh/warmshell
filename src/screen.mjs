// A copy of the terminal's screen (xterm headless), plus what is needed to repaint a real terminal from it.
// It reaches into xterm internals (_core), so the xterm version is pinned exactly in package.json.
import xterm from '@xterm/headless';
import uni from '@xterm/addon-unicode11';

// Private modes a program may switch on and that must be restored after a repaint.
const MODES = { 1: 0, 5: 0, 9: 0, 45: 0, 66: 0, 1000: 0, 1002: 0, 1003: 0, 1004: 0, 1005: 0, 1006: 0, 1015: 0, 1016: 0, 2004: 0, 2031: 0 };

/** Escape codes that select exactly this cell's (or pen's) colours and styles. */
export function sgr(c) {
  const p = [0];
  if (c.isBold()) p.push(1);
  if (c.isDim()) p.push(2);
  if (c.isItalic()) p.push(3);
  if (c.isUnderline()) p.push(4);
  if (c.isBlink()) p.push(5);
  if (c.isInverse()) p.push(7);
  if (c.isInvisible()) p.push(8);
  if (c.isStrikethrough()) p.push(9);
  if (c.isOverline()) p.push(53);
  const col = (v, rgb, pal, base) => {
    if (rgb) p.push(base + 8, 2, (v >> 16) & 255, (v >> 8) & 255, v & 255);
    else if (pal) { if (v < 8) p.push(base + v); else if (v < 16) p.push(base + 52 + v); else p.push(base + 8, 5, v); }
  };
  col(c.getFgColor(), c.isFgRGB(), c.isFgPalette(), 30);
  col(c.getBgColor(), c.isBgRGB(), c.isBgPalette(), 40);
  return `\x1b[${p.join(';')}m`;
}

export class Screen {
  constructor(cols, rows, scrollback) {
    this.t = new xterm.Terminal({ cols, rows, scrollback, allowProposedApi: true, logLevel: 'off' });
    this.t.loadAddon(new uni.Unicode11Addon());
    this.t.unicode.activeVersion = '11';
    this.core = this.t._core;
    this.trimmed = 0;
    this.cleared = false; // history was wiped (ESC[3J) since the last repaint
    this.modes = { ...MODES };
    this.kitty = { normal: [0], alternate: [0] };
    this.otherKeys = 0;
    this.cursorStyle = 0;
    this.title = '';
    this.normal.lines.onTrim((n) => { this.trimmed += n; });
    const p = this.t.parser;
    const on = (id, fn) => p.registerCsiHandler(id, (a) => { fn(a.map((x) => (Array.isArray(x) ? x[0] : x))); return false; });
    const mode = (v) => (a) => { for (const m of a) if (m in this.modes) this.modes[m] = v; };
    on({ prefix: '?', final: 'h' }, mode(1));
    on({ prefix: '?', final: 'l' }, mode(0));
    on({ final: 'J' }, (a) => { if (a[0] === 3) this.cleared = true; });
    on({ prefix: '>', final: 'u' }, (a) => { const s = this.kstack; s.push(a[0] || 0); if (s.length > 32) s.shift(); });
    on({ prefix: '<', final: 'u' }, (a) => { const s = this.kstack; s.splice(Math.max(0, s.length - (a[0] || 1))); if (!s.length) s.push(0); });
    on({ prefix: '=', final: 'u' }, (a) => {
      const s = this.kstack, i = s.length - 1, f = a[0] || 0, how = a[1] || 1;
      s[i] = how === 1 ? f : how === 2 ? s[i] | f : s[i] & ~f;
    });
    on({ prefix: '>', final: 'm' }, (a) => { if (a[0] === 4 || !a[0]) this.otherKeys = a[0] ? a[1] || 0 : 0; });
    on({ intermediates: ' ', final: 'q' }, (a) => { this.cursorStyle = a[0] || 0; });
    p.registerEscHandler({ final: 'c' }, () => { this.modes = { ...MODES }; this.kitty = { normal: [0], alternate: [0] }; this.otherKeys = 0; this.cursorStyle = 0; return false; });
    for (const n of [0, 2]) p.registerOscHandler(n, (s) => { this.title = s.replace(/[\x00-\x1f\x7f]/g, ''); return false; });
  }
  get normal() { return this.core.buffers.normal; }
  get alt() { return this.t.buffer.active.type === 'alternate'; }
  get kstack() { return this.kitty[this.alt ? 'alternate' : 'normal']; }
  get cols() { return this.t.cols; }
  get rows() { return this.t.rows; }
  get x() { return this.t.buffer.active.cursorX; }
  get y() { return this.t.buffer.active.cursorY; }
  get hidden() { return this.core.coreService.isCursorHidden; }
  get pen() { return this.core._inputHandler._curAttrData; }
  /** Number of the cursor's line counted from the start of the session. */
  get absRow() { const b = this.t.buffer.active; return b.baseY + b.cursorY + (this.alt ? 0 : this.trimmed); }
  write(d) { if (d.length) this.core.writeSync(d); }
  resize(c, r) { if (c !== this.cols || r !== this.rows) this.t.resize(c, r); }
  cell(col) { const b = this.t.buffer.active; return b.getLine(b.baseY + b.cursorY)?.getCell(col); }
  rowText(to = this.cols) {
    let s = '';
    for (let x = 0; x < to; x++) { const c = this.cell(x); if (c && c.getWidth()) s += c.getChars() || ' '; }
    return s;
  }
  /** A bookmark on the first visible line; it follows the line as history grows or re-wraps. */
  mark() { return this.normal.addMarker(this.normal.ybase); }

  line(buf, y, fill) {
    const l = buf.getLine(y);
    if (!l) return '';
    let end = this.cols;
    const blank = (c) => !c || (!c.getCode() && c.isBgDefault() && !c.isInverse()) || (c.getWidth() && c.getChars() === '' && c.isBgDefault() && !c.isInverse());
    if (!fill) while (end > 0 && blank(l.getCell(end - 1)) && l.getCell(end - 1)?.getWidth() !== 0) end--;
    let out = '', last = '\x1b[0m';
    for (let x = 0; x < end; x++) {
      const c = l.getCell(x);
      if (!c || c.getWidth() === 0) continue;
      // Last column left empty because a wide character moved to the next line: leave it to the terminal to wrap.
      if (fill && x === this.cols - 1 && blank(c) && buf.getLine(y + 1)?.getCell(0)?.getWidth() === 2) break;
      const s = sgr(c);
      if (s !== last) { out += s; last = s; }
      out += c.getChars() || ' ';
    }
    return last === '\x1b[0m' ? out : out + '\x1b[0m';
  }
  /** Lines from..to as text a terminal can print, keeping soft-wrapped lines joined. */
  lines(buf, from, to) {
    let out = '';
    for (let y = from; y < to; y++) {
      const joined = y + 1 < to && buf.getLine(y + 1)?.isWrapped;
      out += this.line(buf, y, joined);
      if (y + 1 < to && !joined) out += '\r\n';
    }
    return out;
  }
  /**
   * Bytes that bring a terminal to the current state.
   * from: marker of the first line the terminal is missing; 'all' for the whole history; null for the visible screen only.
   */
  repaint(from, maxHistory = Infinity) {
    const N = this.t.buffer.normal, base = N.baseY, alt = this.alt;
    const start0 = '\x1b[?2026l\x1b]8;;\x07\x1b[?1049l\x1b[0m\x1b(B\x0f\x1b[r\x1b[?6l\x1b[4l\x1b[?7h\x1b[?25l';
    let out = start0 + '\x1b[H\x1b[J';
    let start = base, note = '';
    if (from === 'all') start = 0;
    else if (from && this.cleared) { start = 0; out += '\x1b[3J'; } else if (from) {
      if (from.isDisposed || from.line < 0) { start = 0; note = '\x1b[2m[warmshell: some older lines were skipped]\x1b[0m\r\n'; } else start = Math.min(base, from.line);
    }
    if (from) this.cleared = false;
    start = Math.max(start, base - maxHistory);
    if (start < base || !alt) {
      out += note + this.lines(N, start, base + this.rows);
      out += `\x1b[${N.cursorY + 1};${Math.min(N.cursorX, this.cols - 1) + 1}H`;
    } else if (alt) out += this.lines(N, base, base + this.rows) + `\x1b[${N.cursorY + 1};${Math.min(N.cursorX, this.cols - 1) + 1}H`;
    out += this.keys('normal');
    if (alt) {
      out += '\x1b[?1049h\x1b[H\x1b[J' + this.lines(this.t.buffer.alternate, 0, this.rows) + this.keys('alternate');
    }
    for (const m in this.modes) out += `\x1b[?${m}${this.modes[m] ? 'h' : 'l'}`;
    const md = this.t.modes, A = this.core.buffer;
    out += md.applicationKeypadMode ? '\x1b=' : '\x1b>';
    out += `\x1b[>4;${this.otherKeys}m\x1b[${this.cursorStyle} q${this.title ? `\x1b]0;${this.title}\x07` : ""}`;
    if (A.scrollTop !== 0 || A.scrollBottom !== this.rows - 1) out += `\x1b[${A.scrollTop + 1};${A.scrollBottom + 1}r`;
    out += this.cursorTo();
    if (md.originMode) out += `\x1b[?6h\x1b[${Math.max(1, A.y - A.scrollTop + 1)};${Math.min(this.x, this.cols - 1) + 1}H`;
    if (md.insertMode) out += '\x1b[4h';
    if (!md.wraparoundMode) out += '\x1b[?7l';
    out += sgr(this.pen);
    if (!this.hidden) out += '\x1b[?25h';
    return out;
  }
  /** Put the cursor where it is, including the "line is full, wrap next" state. */
  cursorTo() {
    const b = this.t.buffer.active;
    if (b.cursorX < this.cols) return `\x1b[${b.cursorY + 1};${b.cursorX + 1}H`;
    const l = b.getLine(b.baseY + b.cursorY);
    let x = this.cols - 1;
    if (l.getCell(x).getWidth() === 0) x--;
    const c = l.getCell(x);
    return `\x1b[${b.cursorY + 1};${x + 1}H${sgr(c)}${c.getChars() || ' '}`;
  }
  keys(which) {
    const f = this.kitty[which].filter((v, i) => i || v);
    return '\x1b[<99u' + f.map((v) => `\x1b[>${v}u`).join('');
  }
  /** Bytes that hand the terminal back to the local shell in a clean state. */
  leave() {
    let out = '\x1b[?2026l\x1b]8;;\x07';
    if (this.alt) out += '\x1b[<99u\x1b[?1049l';
    out += '\x1b[<99u\x1b[>4;0m\x1b[0m\x1b(B\x0f\x1b[r\x1b[?6l\x1b[4l\x1b[?7h\x1b>';
    for (const m in this.modes) if (this.modes[m]) out += `\x1b[?${m}l`;
    if (this.cursorStyle) out += '\x1b[0 q';
    const N = this.t.buffer.normal;
    let last = this.rows - 1;
    while (last > N.cursorY && !N.getLine(N.baseY + last)?.translateToString(true)) last--;
    return out + `\x1b[${last + 1};1H\x1b[?25h\r\n`;
  }
}
