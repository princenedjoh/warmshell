// Guesses what typing will look like before the server answers. See DESIGN.md, "Prediction".
import { sgr } from './screen.mjs';

const GRACE = 250; // ms after "settled" before an unconfirmed guess counts as wrong
// Text that ends like a place where typed letters always show up. Password questions never look like this.
const PROMPT = /(^|[^\d\s])\s?[$%#❯›➜λ]\s$|^\s*(>{1,3}|[\w.-]+>)\s$/;
const ALT_PROMPT = /^[\s│┃|]*[❯›>]\s$/;

export class Predictor {
  constructor(screen, mode = 'auto') {
    this.s = screen; this.mode = mode; this.enabled = mode === 'always';
    this.cells = new Map(); // column -> {ch, sgr, seq}
    this.cur = null; this.lastSeq = 0; this.start = 0;
    this.trusted = false; this.known = [];
    this.wait = { seq: 0, kind: 'start' }; this.queue = [];
    this.written = 0; this.settled = 0; this.settledAt = 0; this.settledLog = [];
    this.shown = new Map(); this.shownCur = null;
    this.stats = { right: 0, wrong: 0 };
  }
  setRtt(ms) { if (this.mode === 'auto') this.enabled = ms > (this.enabled ? 20 : 30); }

  // ---- keys ----
  key(k, seq) {
    if (k.kind === 'none') return;
    if (!['char', 'bs', 'left', 'right'].includes(k.kind)) this.barrier(k.kind === 'wide' ? 'soft' : k.kind, seq);
    else if (this.wait) this.queue.push({ k, seq });
    else this.place(k, seq);
  }
  barrier(kind, seq) {
    // While already waiting, the stricter reason wins: nothing after Esc is trusted.
    const prev = this.wait?.kind;
    if (prev && prev !== 'soft' && kind === 'soft') kind = prev;
    if (prev === 'esc') kind = 'esc';
    if (!this.wait) this.row = this.s.absRow;
    this.wait = { seq, kind };
    this.queue = [];
  }
  realBlank(c) { const r = this.s.cell(c); return !r || !r.getChars().trim(); }
  faint(c) { const r = this.s.cell(c); return !!r && (r.isDim() || (r.isFgPalette() && (r.getFgColor() === 8 || (r.getFgColor() >= 238 && r.getFgColor() <= 248)))); }
  text(c) { const p = this.cells.get(c); return p ? p.ch : this.s.cell(c)?.getChars() || ' '; }
  style(c) { const p = this.cells.get(c); if (p) return p.sgr; const r = this.s.cell(c); return r ? sgr(r) : '\x1b[0m'; }
  /** End of the text being edited to the right of column c (stops at a wide gap or a box border). */
  tailEnd(c) {
    let e = c, gap = 0;
    for (let x = c; x < this.s.cols; x++) {
      const t = this.text(x);
      if (/[│┃|]/.test(t) && x > this.s.cols - 4) break;
      if (t.trim()) { e = x + 1; gap = 0; } else if (++gap >= 3) break;
    }
    return e;
  }
  place(k, seq) {
    const s = this.s, c = this.cur ?? s.x;
    if (s.core.coreService.isCursorHidden || s.t.modes.insertMode || c >= s.cols) return this.barrier('soft', seq);
    if (this.cur === null && !this.cells.size) {
      // Starting fresh. If the cursor is on another line, or we had no reason to trust yet, look at the prompt again.
      const moved = this.epochRow !== s.absRow;
      if (moved || (!this.trusted && !this.doubt)) {
        if (moved) this.doubt = false;
        this.trusted = !this.doubt && this.context();
      }
      if (moved || this.start > c) { this.start = c; this.epochRow = s.absRow; }
    }
    this.lastSeq = seq;
    if (k.kind === 'left') { if (c > this.start) this.cur = c - 1; else this.barrier('soft', seq); return; }
    const end = this.tailEnd(c), hint = end > c && !this.cells.has(c) && this.faint(c);
    if (k.kind === 'right') { if (c < end && !hint) this.cur = c + 1; else this.barrier('soft', seq); return; }
    for (let x = Math.max(0, c - 1); x < end; x++) if (s.cell(x)?.getWidth() !== 1) return this.barrier('soft', seq);
    const set = (x, ch, st) => this.cells.set(x, { ch, sgr: st, seq });
    if (k.kind === 'bs') {
      if (c <= this.start) return this.barrier('soft', seq);
      if (!hint) for (let x = c; x < end; x++) set(x - 1, this.text(x), this.style(x));
      set(hint || end <= c ? c - 1 : end - 1, ' ', '\x1b[0m');
      this.cur = c - 1;
      return;
    }
    // Near the right edge the text will wrap somewhere we cannot guess.
    if (Math.max(c, hint ? 0 : end) >= s.cols - 3) return this.barrier('soft', seq);
    let st = '\x1b[0m';
    if (c > this.start && this.text(c - 1).trim()) st = this.style(c - 1);
    if (hint) {
      // Grey suggestion text: keep it if we are typing along with it, otherwise it will go away.
      if (this.text(c) !== k.ch) for (let x = c + 1; x < end; x++) if (!this.realBlank(x)) set(x, ' ', '\x1b[0m');
    } else for (let x = end; x > c; x--) set(x, this.text(x - 1), this.style(x - 1));
    set(c, k.ch, st);
    this.cells.get(c).typed = true;
    this.cur = c + 1;
  }

  // ---- answers ----
  /** Call after the screen copy has been updated. written/settled are positions in the input stream. */
  update(written, settled, now) {
    this.written = Math.max(this.written, written);
    if (settled > this.settled) { this.settled = settled; this.settledLog.push([settled, now]); }
    while (this.settledLog.length && now - this.settledLog[0][1] >= GRACE) this.expired = this.settledLog.shift()[0];
    const old = this.expired || 0;
    for (const [c, p] of this.cells) {
      if (p.seq > this.written) continue;
      const real = this.s.cell(c)?.getChars() || ' ';
      if (real === p.ch) {
        this.cells.delete(c);
        if (p.typed && p.ch !== ' ') { this.stats.right++; if (!this.wait) this.trust(); }
      } else if (p.seq <= old) {
        if (this.wait) this.cells.delete(c); else return this.wrong();
      }
    }
    if (this.cur !== null && !this.wait && !this.cells.size && this.lastSeq <= this.written && (this.s.x === this.cur || this.lastSeq <= old)) this.cur = null;
    if (this.wait) {
      if ((this.cells.size || this.cur !== null) && this.written >= this.wait.seq && this.s.absRow !== this.row) this.clear();
      this.resume();
    }
  }
  /** Is the cursor in a place where typed letters surely show up? */
  context() {
    const before = this.s.rowText(this.s.x);
    return this.s.alt ? ALT_PROMPT.test(before) : PROMPT.test(before) || this.known.some((k) => before.startsWith(k));
  }
  trust() {
    this.doubt = false;
    this.trusted = true;
    const p = this.s.rowText(this.start);
    if (/\S\s$/.test(p) && PROMPT.test(p) && !this.known.includes(p)) { this.known.push(p); if (this.known.length > 20) this.known.shift(); }
  }
  resume() {
    const w = this.wait;
    if (this.settled < w.seq || this.written > this.settled) return;
    // Keys up to "settled" are already on the screen; the rest are certainly not.
    const rest = this.queue.filter((q) => q.seq > this.settled);
    this.clear();
    this.wait = null; this.queue = [];
    if (w.kind !== 'soft') {
      this.doubt = w.kind === 'esc';
      this.trusted = !this.doubt && this.context();
      // On a line that begins with a known prompt, everything after the prompt can be edited.
      const before = this.s.rowText(this.s.x), k = this.trusted && this.known.find((p) => before.startsWith(p));
      this.start = k ? Math.min(k.length, this.s.x) : this.s.x;
    }
    this.epochRow = this.s.absRow;
    for (const q of rest) this.key(q.k, q.seq);
  }
  wrong() {
    this.stats.wrong++;
    this.clear();
    this.trusted = false;
    this.wait = { seq: this.lastSeq, kind: 'esc' };
    this.row = this.s.absRow; this.queue = [];
    this.resume();
  }
  clear() { this.cells.clear(); this.cur = null; }
  /** The real terminal was repainted or resized: nothing of ours is on it any more. */
  reset() {
    this.clear(); this.shown.clear(); this.shownCur = null;
    this.wait = { seq: Math.max(this.lastSeq, this.wait?.seq || 0), kind: 'line' }; this.queue = [];
    this.row = this.s.absRow;
  }
  get busy() { return this.cells.size > 0 || this.cur !== null || !!this.wait; }

  // ---- drawing ----
  /** Bytes that remove our drawing, leaving the cursor and colours exactly as the server left them. */
  undo() { return this.paint(new Map(), null); }
  draw() {
    const s = this.s;
    const ok = this.enabled && this.trusted && !s.hidden && s.x < s.cols && !s.pen.extended?.urlId;
    if (!ok) return this.undo();
    return this.paint(this.cells, this.cur);
  }
  paint(cells, cur) {
    const s = this.s, real = s.x;
    let at = this.shownCur ?? real, out = '', styled = false;
    const go = (c) => { if (c < at) out += `\x1b[${at - c}D`; else if (c > at) out += `\x1b[${c - at}C`; at = c; };
    const put = (c, ch, st) => { if (c >= s.cols - 1) return; go(c); out += st + ch; at++; styled = true; };
    for (const c of [...this.shown.keys()].sort((a, b) => a - b)) {
      if (cells.has(c)) continue;
      const r = s.cell(c);
      if (r && r.getWidth() === 1) put(c, r.getChars() || ' ', sgr(r));
      this.shown.delete(c);
    }
    for (const c of [...cells.keys()].sort((a, b) => a - b)) {
      const p = cells.get(c), v = p.sgr + p.ch;
      if (this.shown.get(c) === v) continue;
      put(c, p.ch, p.sgr);
      this.shown.set(c, v);
    }
    go(cur ?? real);
    this.shownCur = cur !== null && cur !== real ? cur : null;
    return styled ? out + sgr(s.pen) : out;
  }
}
