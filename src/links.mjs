// A link carries whole packets (6-byte packet number + body). Two kinds: a byte pipe (SSH) and encrypted UDP.
import { createCipheriv, createDecipheriv } from 'node:crypto';

export class StreamLink {
  constructor(readable, writable, onPacket, onClose) {
    this.reliable = true; this.kind = 'ssh'; this.w = writable; this.closed = false;
    let buf = Buffer.alloc(0);
    const done = () => { if (!this.closed) { this.closed = true; onClose?.(this); } };
    this.feed = (d) => {
      buf = buf.length ? Buffer.concat([buf, d]) : d;
      let i = 0;
      while (buf.length - i >= 2) {
        const n = buf.readUInt16BE(i);
        if (buf.length - i < 2 + n) break;
        if (n >= 6) onPacket(buf.subarray(i + 2, i + 2 + n), this);
        i += 2 + n;
      }
      buf = buf.subarray(i);
    };
    readable.on('data', this.feed);
    for (const s of [readable, writable]) { s.on('close', done); s.on('error', done); }
    readable.on('end', done);
  }
  send(pkt) {
    if (this.closed) return;
    const h = Buffer.allocUnsafe(2);
    h.writeUInt16BE(pkt.length);
    this.w.write(Buffer.concat([h, pkt]));
  }
}

// On the wire: connection id (8) | packet number (6) | ciphertext | tag (16). The nonce is direction + packet number,
// which never repeats under one key because each side only counts up.
export class Sealer {
  constructor(key, id, isServer) { this.key = key; this.id = id; this.out = isServer ? 1 : 0; }
  nonce(dir, num) { const n = Buffer.alloc(12); n[0] = dir; num.copy(n, 6, 0, 6); return n; }
  seal(pkt) {
    const c = createCipheriv('aes-256-gcm', this.key, this.nonce(this.out, pkt));
    c.setAAD(this.id);
    const body = c.update(pkt.subarray(6));
    c.final();
    return Buffer.concat([this.id, pkt.subarray(0, 6), body, c.getAuthTag()]);
  }
  open(d) {
    if (d.length < 30 || !d.subarray(0, 8).equals(this.id)) return null;
    try {
      const num = d.subarray(8, 14);
      const c = createDecipheriv('aes-256-gcm', this.key, this.nonce(1 - this.out, num), { authTagLength: 16 });
      c.setAAD(this.id);
      c.setAuthTag(d.subarray(d.length - 16));
      const body = c.update(d.subarray(14, d.length - 16));
      c.final();
      return Buffer.concat([num, body]);
    } catch { return null; }
  }
}

export class UdpLink {
  constructor(socket, sealer, port, host) {
    this.reliable = false; this.kind = 'udp'; this.closed = false;
    Object.assign(this, { socket, sealer, port, host });
  }
  same(r) { return r.port === this.port && r.address === this.host; }
  send(pkt) {
    // Errors (no network, unreachable) are normal here: the packet is simply lost and sent again later.
    try { this.socket.send(this.sealer.seal(pkt), this.port, this.host, () => {}); } catch {}
  }
}
