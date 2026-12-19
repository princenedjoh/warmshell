// One connection: a reliable, ordered byte stream in each direction, over whichever link works right now.
// Packet: number u48 | flags u8 | time u32 | echoed time u32 | ack u48 | n u8 | n x (from u48, to u48) | (offset u48, len u16, bytes)*
export const F_PING = 1, F_PROBE = 2, F_CLOSE = 4;
const SEG = 1150, MIN_CWND = 16 * SEG, MAX_CWND = 1 << 20;
const NOECHO = 0xffffffff;
const clock = () => Math.floor(performance.now());

export class Conn {
  constructor({ onData, onLink, onClose, onProbeReply }) {
    Object.assign(this, { onData, onLink, onClose, onProbeReply });
    this.link = null;
    this.num = 0; this.maxNum = -1; this.lastRecv = clock();
    this.srtt = 0; this.rttvar = 0; this.minRtt = Infinity;
    this.sndNext = 0; this.sndEnd = 0; this.unsent = []; this.segs = []; this.inflight = 0;
    this.cwnd = 32 * SEG; this.slowStart = true; this.round = { end: 0, sent: 0, lost: 0 };
    this.backoff = 1;
    this.rcvNext = 0; this.ooo = []; // [{off, data}] sorted
    this.peerTs = NOECHO; this.peerTsAt = 0; this.ackAt = 0; this.timer = null; this.dead = false;
  }
  /** Bytes the other side has not confirmed yet. */
  get backlog() { return this.sndEnd - (this.segs.length ? this.segs[0].off : this.sndNext); }
  get rto() { return Math.min(3000, Math.max(200, this.srtt ? this.srtt * 1.1 + 4 * this.rttvar + 20 : 1000) * this.backoff); }
  get silentFor() { return clock() - this.lastRecv; }

  setLink(link) {
    if (this.link === link) return;
    this.link = link;
    for (const s of this.segs) if (!s.acked && !s.lost) { s.lost = true; this.inflight -= s.data.length; }
    this.backoff = 1;
    this.onLink?.(link);
    this.pump();
  }
  write(buf) {
    if (this.dead || !buf.length) return;
    this.unsent.push(buf);
    this.sndEnd += buf.length;
    this.pump();
  }
  take(n) {
    const out = [];
    while (n > 0 && this.unsent.length) {
      const b = this.unsent[0];
      if (b.length <= n) { out.push(b); n -= b.length; this.unsent.shift(); } else { out.push(b.subarray(0, n)); this.unsent[0] = b.subarray(n); n = 0; }
    }
    return out.length === 1 ? out[0] : Buffer.concat(out);
  }
  pump() {
    if (!this.link || this.dead) return;
    for (const s of this.segs) {
      if (!s.lost) continue;
      if (this.inflight >= this.cwnd) break;
      this.sendSeg(s);
    }
    while (this.unsent.length && this.inflight < this.cwnd) {
      const data = this.take(SEG);
      const s = { off: this.sndNext, data, at: 0, acked: false, lost: false, dup: false };
      this.sndNext += data.length;
      this.segs.push(s);
      this.sendSeg(s);
    }
    this.schedule();
  }
  sendSeg(s) {
    s.lost = false; s.at = clock(); this.inflight += s.data.length; this.round.sent++;
    const chunks = [s];
    // Let small packets repeat recent small ones, so a single loss costs nothing.
    if (!this.link.reliable && s.data.length < 400) {
      let room = 600;
      for (let i = this.segs.length - 1; i >= 0 && i >= this.segs.length - 12; i--) {
        const p = this.segs[i];
        if (p === s || p.acked || p.lost) continue;
        if (p.data.length > room) break;
        room -= p.data.length; chunks.push(p);
      }
    }
    this.packet(0, chunks);
  }
  packet(flags, chunks = [], link = this.link) {
    if (!link) return;
    const now = clock();
    const ranges = [];
    for (const o of this.ooo) {
      const l = ranges[ranges.length - 1];
      if (l && l[1] === o.off) l[1] += o.data.length; else ranges.push([o.off, o.off + o.data.length]);
    }
    // The newest ranges matter most once there are many.
    const sack = ranges.length > 8 ? [...ranges.slice(0, 4), ...ranges.slice(-4)] : ranges;
    const h = Buffer.allocUnsafe(22 + 12 * sack.length);
    h.writeUIntBE(this.num++, 0, 6);
    h[6] = flags;
    h.writeUInt32BE(now >>> 0, 7);
    h.writeUInt32BE(this.peerTs === NOECHO ? NOECHO : (this.peerTs + now - this.peerTsAt) >>> 0, 11);
    h.writeUIntBE(this.rcvNext, 15, 6);
    h[21] = sack.length;
    sack.forEach(([a, b], i) => { h.writeUIntBE(a, 22 + i * 12, 6); h.writeUIntBE(b, 28 + i * 12, 6); });
    const parts = [h];
    for (const c of chunks) {
      const ch = Buffer.allocUnsafe(8);
      ch.writeUIntBE(c.off, 0, 6); ch.writeUInt16BE(c.data.length, 6);
      parts.push(ch, c.data);
    }
    if (link === this.link) this.ackAt = 0;
    link.send(Buffer.concat(parts));
  }
  ping() { this.packet(F_PING); }
  probe(link) { this.packet(F_PROBE | F_PING, [], link); }

  receive(p, link) {
    if (this.dead || p.length < 22) return;
    const num = p.readUIntBE(0, 6), flags = p[6], now = clock();
    const fresh = num > this.maxNum;
    this.lastRecv = now;
    if (flags & F_PROBE) {
      if (flags & F_PING) this.packet(F_PROBE, [], link); else this.onProbeReply?.(link);
      return;
    }
    if (fresh) {
      this.maxNum = num;
      this.peerTs = p.readUInt32BE(7); this.peerTsAt = now;
      const echo = p.readUInt32BE(11);
      if (echo !== NOECHO) this.rtt(Math.max(0, (now - echo) | 0));
      if (flags & F_CLOSE) { this.onClose?.(); return; }
      this.onPeerLink?.(link);
    }
    let i = 21;
    const n = p[i++];
    if (p.length < i + n * 12) return;
    const ack = p.readUIntBE(15, 6), sack = [];
    for (let k = 0; k < n; k++, i += 12) sack.push([p.readUIntBE(i, 6), p.readUIntBE(i + 6, 6)]);
    this.handleAck(ack, sack, now);
    let got = false;
    while (i + 8 <= p.length) {
      const off = p.readUIntBE(i, 6), len = p.readUInt16BE(i + 6);
      i += 8;
      if (i + len > p.length) break;
      this.accept(off, p.subarray(i, i + len));
      i += len; got = true;
    }
    if (got && !this.ackAt) this.ackAt = now + 8;
    if (flags & F_PING) this.packet(0);
    this.pump();
  }
  accept(off, data) {
    if (off + data.length <= this.rcvNext) return;
    if (off > this.rcvNext) {
      if (off > this.rcvNext + 4 * MAX_CWND) return;
      let i = this.ooo.length;
      while (i > 0 && this.ooo[i - 1].off > off) i--;
      if (this.ooo[i - 1]?.off !== off) this.ooo.splice(i, 0, { off, data: Buffer.from(data) });
      return;
    }
    const deliver = (d) => { this.rcvNext += d.length; this.onData(Buffer.from(d)); };
    deliver(data.subarray(this.rcvNext - off));
    while (this.ooo.length && this.ooo[0].off <= this.rcvNext) {
      const o = this.ooo.shift();
      if (o.off + o.data.length > this.rcvNext) deliver(o.data.subarray(this.rcvNext - o.off));
    }
  }
  rtt(s) {
    if (s > 60000) return;
    if (!this.srtt) { this.srtt = s || 1; this.rttvar = s / 2; } else {
      this.rttvar += (Math.abs(this.srtt - s) - this.rttvar) / 4;
      this.srtt += (s - this.srtt) / 8;
    }
    this.minRtt = Math.min(this.minRtt, s);
  }
  handleAck(ack, sack, now) {
    let newest = 0, progress = false;
    for (const s of this.segs) {
      if (s.acked) continue;
      const e = s.off + s.data.length;
      if (e <= ack || sack.some(([a, b]) => a <= s.off && e <= b)) {
        s.acked = true; progress = true;
        if (!s.lost) this.inflight -= s.data.length;
        newest = Math.max(newest, s.at);
      }
    }
    if (!progress) return;
    this.backoff = 1;
    // Anything sent clearly before something that arrived is lost.
    if (!this.link?.reliable) {
      const slack = Math.max(10, this.srtt / 8);
      for (const s of this.segs) {
        if (!s.acked && !s.lost && s.at + slack < newest) { s.lost = true; this.inflight -= s.data.length; this.round.lost++; }
      }
    }
    let k = 0;
    while (k < this.segs.length && this.segs[k].acked) k++;
    if (k) this.segs.splice(0, k);
    const una = this.segs.length ? this.segs[0].off : this.sndNext;
    if (una >= this.round.end) this.endRound();
    this.onAck?.();
  }
  endRound() {
    const { sent, lost } = this.round;
    const queueing = this.srtt > this.minRtt * 1.5 + 100;
    if (sent >= 8 && lost / sent > 0.15) { this.cwnd *= 0.7; this.slowStart = false; } else if (queueing) { this.cwnd *= 0.85; this.slowStart = false; } else if (this.unsent.length) this.cwnd *= this.slowStart ? 2 : 1.15;
    this.cwnd = Math.min(MAX_CWND, Math.max(MIN_CWND, this.cwnd));
    this.round = { end: this.sndNext, sent: 0, lost: 0 };
  }
  schedule() {
    clearTimeout(this.timer);
    this.timer = null;
    if (this.dead || !this.link) return;
    const now = clock();
    let at = this.ackAt || Infinity;
    if (!this.link.reliable) {
      const first = this.segs.find((s) => !s.acked && !s.lost);
      if (first) at = Math.min(at, first.at + this.rto);
      const last = this.segs[this.segs.length - 1];
      if (last && !last.acked && !last.lost && !last.dup && last.data.length < 400) at = Math.min(at, last.at + 25);
    }
    if (at !== Infinity) this.timer = setTimeout(() => this.tick(), Math.max(1, at - now));
  }
  tick() {
    const now = clock();
    if (!this.link.reliable) {
      const last = this.segs[this.segs.length - 1];
      if (last && !last.acked && !last.lost && !last.dup && last.data.length < 400 && now >= last.at + 25) {
        last.dup = true; // the end of a burst has nothing after it to reveal a loss, so send it twice
        this.packet(0, [last]);
      }
      const first = this.segs.find((s) => !s.acked && !s.lost);
      if (first && now >= first.at + this.rto) {
        // Nothing came back in time: treat everything that old as lost.
        const limit = now - this.rto;
        for (const s of this.segs) if (!s.acked && !s.lost && s.at <= limit) { s.lost = true; this.inflight -= s.data.length; }
        this.backoff = Math.min(4, this.backoff * 1.5);
      }
    }
    if (this.ackAt && now >= this.ackAt) this.packet(0);
    this.pump();
  }
  close() {
    if (this.dead) return;
    for (let i = 0; i < 3; i++) this.packet(F_CLOSE);
    this.destroy();
  }
  destroy() { this.dead = true; clearTimeout(this.timer); }
}
