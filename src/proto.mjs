import { readFileSync } from 'node:fs';

export const PROTO = 1;
export const VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url))).version;
export const MARK = '\x01WARMSHELL ';

// Messages inside the reliable stream: type u8, length u32, payload.
export const MSG = {
  INPUT: 1, RESIZE: 2, // client -> server
  DATA: 10, SETTLED: 11, EXIT: 12, TAKEN: 13, // server -> client
};
export const DATA_DEFLATED = 1;
export const DATA_RESET = 2; // a repaint: forget guesses and any half-received sequence

export function encodeMsg(type, payload = Buffer.alloc(0)) {
  const h = Buffer.allocUnsafe(5);
  h[0] = type;
  h.writeUInt32BE(payload.length, 1);
  return Buffer.concat([h, payload]);
}

export class MsgReader {
  constructor(onMsg) { this.onMsg = onMsg; this.parts = []; this.size = 0; this.need = 5; }
  push(buf) {
    this.parts.push(buf);
    this.size += buf.length;
    if (this.size < this.need) return;
    let b = this.parts.length === 1 ? this.parts[0] : Buffer.concat(this.parts);
    for (;;) {
      if (b.length < 5) { this.need = 5; break; }
      const len = b.readUInt32BE(1);
      if (b.length < 5 + len) { this.need = 5 + len; break; }
      const type = b[0], payload = b.subarray(5, 5 + len);
      b = b.subarray(5 + len);
      this.onMsg(type, payload);
    }
    this.parts = b.length ? [b] : [];
    this.size = b.length;
  }
}

export function u48(n) { const b = Buffer.allocUnsafe(6); b.writeUIntBE(n, 0, 6); return b; }
export const validName = (n) => typeof n === 'string' && /^[A-Za-z0-9_][A-Za-z0-9._-]{0,39}$/.test(n);
