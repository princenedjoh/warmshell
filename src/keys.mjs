// Splits typed bytes into keys and says what each one means for prediction.
// kinds: char, bs, left, right, line (Enter, Tab, Ctrl keys, up/down...: wait for the answer), esc, paste,
// none (not typed by a person: mouse, focus, replies from the terminal), detach.
const dec = new TextDecoder();

export class KeyParser {
  constructor() { this.pending = Buffer.alloc(0); this.inPaste = false; this.prefix = false; }
  /** Returns [{kind, bytes, ch}]. Every input byte is in exactly one key. */
  push(data) {
    const b = this.pending.length ? Buffer.concat([this.pending, data]) : data;
    this.pending = Buffer.alloc(0);
    const out = [];
    let i = 0;
    while (i < b.length) {
      const k = this.next(b, i);
      if (!k) { this.pending = Buffer.from(b.subarray(i)); break; } // incomplete: the caller flushes it if nothing follows
      i += k.bytes.length;
      if (this.prefix) {
        this.prefix = false;
        if (k.kind === 'char' && (k.ch === '.' || k.ch === 'd')) { out.push({ kind: 'detach', bytes: Buffer.alloc(0) }); break; }
        // Not a command: send the Ctrl-^ we kept back (pressing it twice sends it once).
        out.push({ kind: 'line', bytes: this.prefixBytes });
        if (k.kind === 'prefix') continue;
      } else if (k.kind === 'prefix') { this.prefix = true; this.prefixBytes = Buffer.from(k.bytes); continue; }
      out.push(k);
    }
    return out;
  }
  flush() {
    const p = this.pending;
    this.pending = Buffer.alloc(0);
    return p.length ? [{ kind: 'line', bytes: p }] : [];
  }
  next(b, i) {
    const c = b[i];
    const mk = (kind, n, ch) => ({ kind, bytes: b.subarray(i, i + n), ch });
    if (this.inPaste) {
      const e = b.indexOf('\x1b[201~', i);
      if (e < 0) {
        let keep = Math.min(5, b.length - i);
        while (keep && !'\x1b[201~'.startsWith(b.toString('latin1', b.length - keep))) keep--;
        return b.length - i - keep ? mk('paste', b.length - i - keep) : null;
      }
      this.inPaste = false;
      return mk('paste', e + 6 - i);
    }
    if (c === 0x7f || c === 0x08) return mk('bs', 1);
    if (c === 0x1e) return mk('prefix', 1);
    if (c === 0x1b) {
      const d = b[i + 1];
      if (d === undefined) return mk('esc', 1);
      if (d === 0x5b) {
        if (b[i + 2] === 0x4d) return b.length >= i + 6 ? mk('none', 6) : null;
        let j = i + 2;
        while (j < b.length && b[j] >= 0x20 && b[j] < 0x40) j++;
        if (j >= b.length) return null;
        const f = String.fromCharCode(b[j]), a = b.toString('latin1', i + 2, j), n = j + 1 - i;
        if (a === '' && f === 'D') return mk('left', n);
        if (a === '' && f === 'C') return mk('right', n);
        if (a === '' && (f === 'I' || f === 'O')) return mk('none', n);
        if (f === '~' && a === '200') { this.inPaste = true; return mk('paste', n); }
        if (f === '~' && /^27;[56];(54|94)$/.test(a)) return mk('prefix', n);
        if (/^[?<>]/.test(a) || f === 'R' || f === 't' || f === 'y' || (f === 'n' && a.startsWith('?'))) return mk('none', n);
        if (f === 'u') {
          if (/^(54|94)(:\d*)*;[56](:1)?$/.test(a)) return mk('prefix', n);
          if (/^127(;1)?$/.test(a)) return mk('bs', n);
          if (/^27\b/.test(a)) return mk('esc', n);
        }
        return mk('line', n);
      }
      if (d === 0x4f) {
        if (b[i + 2] === undefined) return null;
        return mk(b[i + 2] === 0x44 ? 'left' : b[i + 2] === 0x43 ? 'right' : 'line', 3);
      }
      if (d === 0x5d || d === 0x50 || d === 0x5f) { // a reply from the terminal: colour, version...
        for (let j = i + 2; j < b.length; j++) {
          if (b[j] === 0x07) return mk('none', j + 1 - i);
          if (b[j] === 0x1b && b[j + 1] === 0x5c) return mk('none', j + 2 - i);
        }
        return null;
      }
      return mk('line', 2);
    }
    if (c < 0x20) return mk('line', 1);
    const n = c < 0x80 ? 1 : c >= 0xf0 ? 4 : c >= 0xe0 ? 3 : c >= 0xc0 ? 2 : 1;
    if (i + n > b.length) return null;
    const ch = dec.decode(b.subarray(i, i + n));
    // Only characters that are certainly one column wide and do not combine with others.
    const p = ch.codePointAt(0);
    return mk((p >= 0x20 && p < 0x7f) || (p >= 0xa1 && p < 0x300 && p !== 0xad) ? 'char' : 'wide', n, ch);
  }
}
