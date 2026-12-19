// Finds places in terminal output where it is safe to insert our own drawing: between complete characters and escape
// sequences, and outside synchronized updates (ESC[?2026h ... ESC[?2026l).
const GROUND = 0, ESC = 1, CSI = 2, STR = 3, STR_ESC = 4, ESC_INT = 5;

export class Boundary {
  constructor() { this.reset(); }
  reset() { this.st = GROUND; this.utf = 0; this.csi = ''; this.sync = false; }
  get ground() { return this.st === GROUND && this.utf === 0; }
  get safe() { return this.ground && !this.sync; }
  /** Feed bytes. Returns how many leading bytes end at the last safe place (-1 if there is none). */
  scan(buf) {
    let cut = this.safe ? 0 : -1;
    for (let i = 0; i < buf.length; i++) {
      const c = buf[i];
      switch (this.st) {
        case GROUND:
          if (c === 0x1b) { this.st = ESC; this.utf = 0; } else if (c < 0x80) this.utf = 0;
          else if (c >= 0xc0) this.utf = c >= 0xf0 ? 3 : c >= 0xe0 ? 2 : 1;
          else if (this.utf) this.utf--;
          break;
        case ESC:
          if (c === 0x5b) { this.st = CSI; this.csi = ''; } else if (c === 0x5d || c === 0x50 || c === 0x58 || c === 0x5e || c === 0x5f) this.st = STR;
          else if (c >= 0x20 && c < 0x30) this.st = ESC_INT;
          else if (c !== 0x1b) this.st = GROUND;
          break;
        case ESC_INT:
          if (c >= 0x30) this.st = GROUND; else if (c === 0x1b) this.st = ESC;
          break;
        case CSI:
          if (c >= 0x40 && c < 0x7f) {
            this.st = GROUND;
            if (this.csi === '?2026') { if (c === 0x68) this.sync = true; else if (c === 0x6c) this.sync = false; }
          } else if (c === 0x1b) this.st = ESC; else if (c === 0x18 || c === 0x1a) this.st = GROUND;
          else if (this.csi.length < 32) this.csi += String.fromCharCode(c);
          break;
        case STR:
          if (c === 0x1b) this.st = STR_ESC; else if (c === 0x07 || c === 0x18 || c === 0x1a) this.st = GROUND;
          break;
        case STR_ESC:
          // ESC inside a string is either its end (ESC \) or, in tmux wrapping, a doubled ESC that is part of it.
          this.st = c === 0x5c ? GROUND : c === 0x07 ? GROUND : STR;
          break;
      }
      if (this.st === GROUND && this.utf === 0 && !this.sync) cut = i + 1;
    }
    return cut;
  }
}
