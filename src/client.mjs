// The laptop side: the user's own terminal in, the server's raw output out, with guesses drawn on top.
import dgram from 'node:dgram';
import { lookup } from 'node:dns/promises';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { Screen } from './screen.mjs';
import { Boundary } from './boundary.mjs';
import { KeyParser } from './keys.mjs';
import { Predictor } from './predict.mjs';
import { Conn } from './conn.mjs';
import { StreamLink, UdpLink, Sealer } from './links.mjs';
import { inflateRawSync } from 'node:zlib';
import { PROTO, MSG, MsgReader, encodeMsg, DATA_DEFLATED, DATA_RESET } from './proto.mjs';
import { reach } from './bootstrap.mjs';

const ENV = ['TERM', 'COLORTERM', 'TERM_PROGRAM', 'TERM_PROGRAM_VERSION', 'LANG', 'LC_TERMINAL', 'LC_TERMINAL_VERSION'];

async function udpAddress(target) {
  if (target.host === 'local') return '127.0.0.1';
  let host = target.host.replace(/^.*@/, '');
  if (/ssh$/.test(target.ssh[0])) {
    const out = await new Promise((r) => execFile(target.ssh[0], [...target.ssh.slice(1), '-G', target.host], (e, o) => r(e ? '' : o)));
    host = /^hostname (.+)$/m.exec(out)?.[1] || host; // honours aliases in ~/.ssh/config
  }
  return (await lookup(host, { family: 4 })).address;
}

/** Runs until the session ends or the user leaves. Resolves { code, message }. */
export async function attach(target, session, { create = true, predict = 'auto', udp: useUdp = true, history = 5000, onOpen } = {}) {
  const out = process.stdout, inp = process.stdin;
  if (!inp.isTTY || !out.isTTY) throw new Error('warmshell needs a terminal');
  const key = randomBytes(32), id = randomBytes(8);
  const size = () => [out.columns || 80, out.rows || 24];
  let [cols, rows] = size();
  const hello = { proto: PROTO, session, key: key.toString('base64'), connId: id.toString('hex') };
  const env = Object.fromEntries(ENV.filter((k) => process.env[k]).map((k) => [k, process.env[k]]));
  const first = await reach(target, { ...hello, op: 'attach', create, cols, rows, env, history }, { onInstall: () => process.stderr.write('warmshell: first time on this server, installing the server part...\n') });
  if (!first.reply.ok) { first.child.kill(); throw new Error(first.reply.error); }
  onOpen?.();

  return new Promise((resolve) => {
    const screen = new Screen(cols, rows, 200), bound = new Boundary();
    const keys = new KeyParser(), guess = new Predictor(screen, predict);
    const sealer = new Sealer(key, id, false);
    let held = Buffer.alloc(0), holdTimer = null, sent = 0, settled = 0, written = 0, over = false;

    // ---- server -> terminal ----
    const now = () => performance.now();
    function show(d) { // d: bytes up to a safe place
      const before = guess.undo();
      screen.write(d);
      guess.update(written, settled, now());
      const after = guess.draw();
      out.write(before || after ? Buffer.concat([Buffer.from(before), d, Buffer.from(after)]) : d);
    }
    function release() { // the rest of a synchronized update is taking too long: show what we have
      holdTimer = null;
      if (bound.ground && held.length) { const d = held; held = Buffer.alloc(0); out.write(guess.undo()); screen.write(d); out.write(d); }
    }
    function onMsg(type, p) {
      if (type === MSG.DATA) {
        written = p.readUIntBE(1, 6);
        const d = p[0] & DATA_DEFLATED ? inflateRawSync(p.subarray(7)) : p.subarray(7);
        if (p[0] & DATA_RESET) {
          held = Buffer.alloc(0); bound.reset();
          guess.reset();
        }
        const cut = bound.scan(d);
        if (cut < 0) held = Buffer.concat([held, d]);
        else {
          const ready = held.length ? Buffer.concat([held, d.subarray(0, cut)]) : d.subarray(0, cut);
          held = Buffer.from(d.subarray(cut));
          if (ready.length) show(ready);
        }
        clearTimeout(holdTimer); holdTimer = null;
        if (held.length > 1 << 20) release(); else if (held.length) holdTimer = setTimeout(release, 1000);
      } else if (type === MSG.SETTLED) {
        settled = p.readUIntBE(0, 6); written = Math.max(written, settled);
        refresh();
      } else if (type === MSG.EXIT) finish(p[0], `session "${session}" ended`);
      else if (type === MSG.TAKEN) finish(0, `session "${session}" was opened in another window`);
    }
    let graceTimer = null;
    function refresh() {
      guess.update(written, settled, now());
      const s = guess.draw();
      if (s) out.write(s);
      clearTimeout(graceTimer);
      if (guess.cells.size || guess.cur !== null) graceTimer = setTimeout(refresh, 100);
    }

    // ---- keyboard -> server ----
    let keyTimer = null;
    function typed(list) {
      const bytes = [];
      let leave = false;
      for (const k of list) {
        if (k.kind === 'detach') { leave = true; break; }
        bytes.push(k.bytes);
        sent += k.bytes.length;
        guess.key(k, sent);
      }
      const b = Buffer.concat(bytes);
      const s = guess.draw(); // draw first: this is what makes typing feel local
      if (s) out.write(s);
      if (b.length) conn.write(encodeMsg(MSG.INPUT, b));
      if (leave) finish(0, `left "${session}" running`);
    }
    const onInput = (d) => {
      clearTimeout(keyTimer);
      typed(keys.push(d));
      if (keys.pending.length) keyTimer = setTimeout(() => typed(keys.flush()), 40);
    };
    let sizeTimer = null;
    const onResize = () => {
      clearTimeout(sizeTimer);
      sizeTimer = setTimeout(() => {
        const [c, r] = size();
        if (c === cols && r === rows) return;
        cols = c; rows = r;
        screen.resize(c, r); guess.reset();
        const p = Buffer.alloc(4); p.writeUInt16BE(c, 0); p.writeUInt16BE(r, 2);
        conn.write(encodeMsg(MSG.RESIZE, p));
      }, 60);
    };

    // ---- links ----
    const reader = new MsgReader(onMsg);
    const conn = new Conn({ onData: (d) => { if (!over) reader.push(d); }, onProbeReply: (l) => { if (l.kind === 'udp' && !l.closed && conn.link !== l) useLink(l); } });
    const receive = (p, l) => { conn.receive(p, l); guess.setRtt(conn.srtt); };
    let ssh = null, sshLink = null, dials = new Set(), retryAt = 0, udpAddr = null, udpPort = first.reply.udpPort, udpSock = null, udpLink = null, probes = 0, lastProbe = 0, udpSince = 0;

    function useLink(l) {
      conn.setLink(l);
      conn.ping(); // tells the server to answer on this link
      if (l.kind === 'udp') udpSince = now();
    }
    function adopt({ child, rest }) {
      ssh = child;
      const l = new StreamLink(child.stdout, child.stdin, receive, () => { if (sshLink === l) { sshLink = null; ssh = null; } });
      sshLink = l;
      child.on('exit', () => { if (sshLink === l) { sshLink = null; ssh = null; } });
      if (rest.length) l.feed(rest);
      useLink(l);
      child.stdout.resume();
      probes = 0;
    }
    function openUdp() {
      if (!udpAddr || !udpPort) return null;
      if (udpLink) udpLink.closed = true;
      try { udpSock?.close(); } catch {}
      const sock = dgram.createSocket('udp4');
      const l = new UdpLink(sock, sealer, udpPort, udpAddr);
      sock.on('error', () => {});
      sock.on('message', (d) => { const p = sealer.open(d); if (p) receive(p, l); });
      sock.bind(0, () => { try { sock.setRecvBufferSize(1 << 20); } catch {} });
      udpSock = sock; udpLink = l;
      return l;
    }
    // A login started while the network is down can hang, so start a new one every few seconds and take the first that works.
    function stopDials(except) { for (const d of dials) if (d !== except) d.child.kill(); dials.clear(); }
    function redial() {
      if (dials.size >= 3 || now() < retryAt) return;
      retryAt = now() + 4000;
      const d = reach(target, { ...hello, op: 'resume' }, { quiet: true });
      dials.add(d);
      const timer = setTimeout(() => d.child.kill(), 30000);
      d.then((r) => {
        clearTimeout(timer);
        if (over || !dials.has(d)) return r.child.kill();
        stopDials(d);
        if (r.reply.ok) { if (r.reply.udpPort) udpPort = r.reply.udpPort; adopt(r); return; }
        r.child.kill();
        if (r.reply.error === 'gone') finish(1, `session "${session}" is no longer waiting for this window: it ended, the server restarted, or it was opened elsewhere`);
        else finish(1, r.reply.error);
      }, () => { clearTimeout(timer); dials.delete(d); });
    }

    let offline = false, lastTick = Date.now();
    const tick = setInterval(() => {
      const wall = Date.now(), slept = wall - lastTick > 4000;
      lastTick = wall;
      const patience = Math.max(4000, conn.srtt * 3 + 2500);
      if (slept) conn.lastRecv = Math.min(conn.lastRecv, now() - patience - 1); // the laptop was asleep: check at once
      const silent = conn.silentFor, down = silent > patience || (conn.link?.closed && conn.link.kind === 'ssh');
      if (silent > 2000) conn.ping();
      if (down) {
        // Try both ways back at once: UDP from a fresh socket, and a new SSH login. The first to answer wins.
        if (useUdp && now() - lastProbe > 2500) { lastProbe = now(); const l = openUdp(); if (l) conn.probe(l); }
        if (sshLink && (conn.link !== sshLink || silent > patience * 2)) { const c = ssh; ssh = null; sshLink = null; c?.kill(); }
        if (!sshLink) redial();
      } else {
        if (dials.size && conn.link?.kind === 'udp' && silent < 1500) stopDials();
        if (conn.link?.kind === 'ssh' && useUdp && udpAddr && now() - lastProbe > (probes < 8 ? 900 : 15000)) {
          lastProbe = now(); probes++;
          const l = udpLink && probes < 8 && !udpLink.closed ? udpLink : openUdp();
          if (l) conn.probe(l);
        }
        if (conn.link?.kind === 'udp' && ssh && now() - udpSince > 10000) { const c = ssh; ssh = null; sshLink = null; c.kill(); }
      }
      // Say it in the window title: drawing on the screen would end up in the scrollback.
      const off = silent > Math.max(6000, patience);
      if (off) out.write(`\x1b]0;[offline ${Math.round(silent / 1000)}s] ${screen.title || session}\x07`);
      else if (offline) out.write(`\x1b]0;${screen.title || session}\x07`);
      offline = off;
    }, 500);

    // ---- the end ----
    function finish(code, message) {
      if (over) return;
      over = true;
      clearInterval(tick);
      for (const t of [holdTimer, graceTimer, keyTimer, sizeTimer]) clearTimeout(t);
      out.write(guess.undo() + screen.leave());
      conn.packet(0);
      conn.close();
      inp.off('data', onInput); inp.setRawMode(false); inp.pause();
      out.off('resize', onResize);
      setTimeout(() => { // let the goodbye leave
        ssh?.kill(); stopDials();
        try { udpSock?.close(); } catch {}
        resolve({ code, message });
      }, 60);
    }
    process.on('SIGHUP', () => finish(0, ''));
    process.on('SIGTERM', () => finish(0, ''));
    process.on('uncaughtException', (e) => { finish(1, 'internal error: ' + (e?.stack || e)); });

    inp.setRawMode(true);
    inp.on('data', onInput); inp.resume();
    out.on('resize', onResize);
    out.write('\n'.repeat(rows)); // move what is on the screen into scrollback
    adopt(first);
    if (useUdp) udpAddress(target).then((a) => { udpAddr = a; const l = openUdp(); if (l && !over) { lastProbe = now(); conn.probe(l); } }, () => {});
  });
}
