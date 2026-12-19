// The server side of one session: owns the shell and the screen copy, and streams to at most one client.
import net from 'node:net';
import dgram from 'node:dgram';
import { existsSync, unlinkSync, chmodSync } from 'node:fs';
import { deflateRawSync } from 'node:zlib';
import { userInfo, homedir } from 'node:os';
import pty from '@lydell/node-pty';
import { Screen } from './screen.mjs';
import { Boundary } from './boundary.mjs';
import { Conn } from './conn.mjs';
import { StreamLink, UdpLink, Sealer } from './links.mjs';
import { PROTO, VERSION, MSG, MsgReader, encodeMsg, DATA_DEFLATED, DATA_RESET, u48 } from './proto.mjs';
import { ensureDirs, sockPath } from './paths.mjs';

const HISTORY = Number(process.env.WARMSHELL_HISTORY) || 10000;
const LIMIT = 128 * 1024, RESUME = 24 * 1024; // when to stop queueing raw output, and when to start again
const AWAY = 12000, SETTLE = 40;

function termFor(term) {
  const dirs = [process.env.TERMINFO, homedir() + '/.terminfo', '/etc/terminfo', '/lib/terminfo', '/usr/share/terminfo', '/usr/lib/terminfo'].filter(Boolean);
  if (term && /^[\w.+-]+$/.test(term) && dirs.some((d) => existsSync(`${d}/${term[0]}/${term}`) || existsSync(`${d}/${term.charCodeAt(0).toString(16)}/${term}`))) return term;
  return 'xterm-256color';
}

export async function runDaemon(hello) {
  ensureDirs();
  const name = hello.session, path = sockPath(name);
  const size = (v, d) => Math.min(1000, Math.max(2, Number(v) || d));
  let cols = size(hello.cols, 80), rows = size(hello.rows, 24);
  const screen = new Screen(cols, rows, HISTORY);
  const bound = new Boundary();
  const created = Date.now();
  let client = null, inputAt = 0, settledAt = 0, exited = false;

  const env = { ...process.env };
  for (const k of Object.keys(env)) if (/^(WARMSHELL_|TMUX|npm_)/.test(k) || k === 'TERMCAP') delete env[k];
  Object.assign(env, {
    TERM: termFor(hello.env?.TERM), WARMSHELL_SESSION: name,
    // Claude Code: print normally instead of the full-screen view, so scrolling is local.
    CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN: env.CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN ?? '1',
  });
  for (const k of ['COLORTERM', 'TERM_PROGRAM', 'TERM_PROGRAM_VERSION', 'LANG', 'LC_TERMINAL', 'LC_TERMINAL_VERSION']) {
    if (typeof hello.env?.[k] === 'string' && (k !== 'LANG' || !env.LANG)) env[k] = hello.env[k];
  }
  const shell = process.env.SHELL || userInfo().shell || '/bin/sh';

  // Listen first: if another process won the race for this name, this one must not start a shell.
  const server = net.createServer(onSocket);
  await new Promise((res, rej) => { server.once('error', rej); server.listen(path, res); });
  chmodSync(path, 0o600);

  const udp = dgram.createSocket('udp4');
  let udpPort = 0;
  udp.on('message', (d, r) => {
    const p = client?.sealer.open(d);
    if (!p) return;
    const l = client.udp?.same(r) ? client.udp : new UdpLink(udp, client.sealer, r.port, r.address);
    client.conn.receive(p, l);
  });
  for (let i = 0; i < 30 && !udpPort; i++) {
    const port = 60000 + Math.floor(Math.random() * 1000);
    await new Promise((res) => {
      const fail = () => res();
      udp.once('error', fail);
      udp.bind(port, () => { udp.off('error', fail); udpPort = port; res(); });
    });
  }
  udp.on('error', () => {});
  try { udp.setRecvBufferSize(1 << 20); udp.setSendBufferSize(1 << 20); } catch {}

  const args = /\/(ba|z|fi|k|da|a)?sh$/.test(shell) ? ['-l'] : [];
  const proc = pty.spawn(shell, args, { name: env.TERM, cols, rows, cwd: homedir(), env, encoding: null });

  // ---- output ----
  let chunks = [], flushTimer = null, firstAt = 0;
  const flush = () => {
    clearTimeout(flushTimer); flushTimer = null;
    if (!chunks.length) return;
    const d = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
    chunks = [];
    bound.scan(d);
    screen.write(d);
    if (client) { if (client.mark) catchUp(); else sendData(d, 0); }
  };
  proc.onData((d) => {
    d = Buffer.from(d);
    if (!chunks.length) firstAt = performance.now();
    chunks.push(d);
    if (d.length >= 4096 || performance.now() - firstAt > 8) flush();
    else { clearTimeout(flushTimer); flushTimer = setTimeout(flush, 2); } // gather the pieces of one repaint
  });
  // While nobody is looking, or the client is behind, the screen copy answers the program's questions.
  screen.t.onData((s) => { if (!client || client.mark) proc.write(s); });

  function sendData(d, flags) {
    let body = d;
    if (d.length > 160) {
      const z = deflateRawSync(d, { level: 6 });
      if (z.length < d.length) { body = z; flags |= DATA_DEFLATED; }
    }
    client.conn.write(encodeMsg(MSG.DATA, Buffer.concat([Buffer.from([flags]), u48(inputAt), body])));
    if (client.conn.backlog > LIMIT) fallBehind();
  }
  function fallBehind() { if (client && !client.mark) { client.mark = screen.mark(); screen.cleared = false; } }
  function catchUp(force) {
    if (!client?.mark || client.conn.silentFor > AWAY || client.conn.backlog > RESUME) return;
    if (!bound.ground || (bound.sync && !force)) { client.retry ??= setTimeout(() => { if (client) { client.retry = null; catchUp(true); } }, 100); return; }
    const m = client.mark;
    client.mark = null;
    const out = Buffer.from(screen.repaint(m, m === 'all' ? client.history : Infinity));
    m.dispose?.();
    sendData(out, DATA_RESET);
    sendSettled();
  }
  function sendSettled() { client?.conn.write(encodeMsg(MSG.SETTLED, u48(settledAt))); }

  // ---- input ----
  function onMsg(type, p) {
    if (type === MSG.INPUT && !exited) {
      flush(); // output so far was produced before this key
      proc.write(p);
      inputAt += p.length;
      const at = inputAt, from = client;
      setTimeout(() => { if (client === from) { flush(); settledAt = at; sendSettled(); } }, SETTLE);
    } else if (type === MSG.RESIZE && p.length >= 4) resize(p.readUInt16BE(0), p.readUInt16BE(2));
  }
  let repaintTimer = null;
  function resize(c, r) {
    c = size(c, 80); r = size(r, 24);
    if (c === cols && r === rows) return;
    flush();
    cols = c; rows = r;
    screen.resize(c, r);
    if (!exited) proc.resize(c, r);
    clearTimeout(repaintTimer);
    const again = (n) => {
      if (!client || client.mark) return;
      if (!bound.safe && n) { repaintTimer = setTimeout(again, 50, n - 1); return; }
      if (bound.ground) { sendData(Buffer.from(screen.repaint(null)), DATA_RESET); sendSettled(); }
    };
    repaintTimer = setTimeout(again, 150, 10); // terminals re-wrap text their own way, so draw the screen once more
  }

  // ---- clients ----
  function attach(h) {
    dropClient(MSG.TAKEN);
    const key = Buffer.from(h.key, 'base64'), id = Buffer.from(h.connId, 'hex');
    if (key.length !== 32 || id.length !== 8) throw new Error('bad hello');
    const c = { id: h.connId, sealer: new Sealer(key, id, true), mark: 'all', history: Math.max(0, Number(h.history ?? 5000) || 0) };
    const reader = new MsgReader(onMsg);
    c.conn = new Conn({ onData: (d) => reader.push(d), onClose: () => { if (client === c) dropClient(); } });
    c.conn.onAck = () => { if (client === c) catchUp(); };
    // Answer on the link the client last used.
    c.conn.onPeerLink = (l) => { if (l.kind === 'udp') c.udp = l; c.conn.setLink(l); if (c.mark) setImmediate(catchUp); };
    resize(h.cols, h.rows);
    clearTimeout(repaintTimer); // the new client starts from a full repaint anyway
    flush();
    inputAt = settledAt = 0;
    client = c;
    return c;
  }
  function dropClient(reason) {
    if (!client) return;
    const c = client;
    client = null;
    clearTimeout(c.retry);
    c.mark?.dispose?.();
    if (reason) { c.conn.write(encodeMsg(reason)); setTimeout(() => c.conn.destroy(), 3000).unref(); } else c.conn.destroy();
  }
  setInterval(() => {
    if (!client) return;
    if (client.conn.silentFor > AWAY) fallBehind();
    else if (client.mark) catchUp();
  }, 1000).unref();

  function info() {
    return { name, pid: process.pid, created, cols, rows, title: screen.title, version: VERSION, attached: !!client && client.conn.silentFor < AWAY };
  }
  function onSocket(sock) {
    let buf = Buffer.alloc(0);
    sock.on('error', () => {});
    const first = (d) => {
      buf = Buffer.concat([buf, d]);
      const nl = buf.indexOf(10);
      if (nl < 0) { if (buf.length > 65536) sock.destroy(); return; }
      sock.off('data', first);
      let h;
      try { h = JSON.parse(buf.toString('utf8', 0, nl)); } catch { return sock.destroy(); }
      const rest = buf.subarray(nl + 1);
      const reply = (o) => sock.write(JSON.stringify({ proto: PROTO, version: VERSION, ...o }) + '\n');
      if (h.op === 'info') { reply(info()); return sock.end(); }
      if (h.op === 'kill') { reply({ ok: true }); sock.end(); return kill(); }
      if (h.proto !== PROTO) { reply({ error: `session "${name}" was started by warmshell ${VERSION}, which speaks an older or newer protocol` }); return sock.end(); }
      let c = client;
      if (h.op === 'resume') { if (c?.id !== h.connId) { reply({ error: 'gone' }); return sock.end(); } } else {
        try { c = attach(h); } catch (e) { reply({ error: e.message }); return sock.end(); }
      }
      reply({ ok: true, udpPort, session: name, created });
      const link = new StreamLink(sock, sock, (p, l) => c.conn.receive(p, l));
      c.conn.setLink(link);
      if (rest.length) link.feed(rest);
      if (c.mark) catchUp();
    };
    sock.on('data', first);
  }

  // ---- the end ----
  function finish() { try { unlinkSync(path); } catch {} process.exit(0); }
  function kill() {
    try { proc.kill('SIGHUP'); } catch {}
    setTimeout(() => { try { proc.kill('SIGKILL'); } catch {} }, 2000).unref();
    setTimeout(finish, 3000);
  }
  proc.onExit(({ exitCode }) => {
    setTimeout(() => {
      flush();
      exited = true;
      server.close(); try { unlinkSync(path); } catch {}
      if (!client) return finish();
      if (client.mark) { client.conn.lastRecv = performance.now(); catchUp(true); }
      client.conn.write(encodeMsg(MSG.EXIT, Buffer.from([exitCode & 255])));
      const t0 = Date.now();
      setInterval(() => { if (!client || client.conn.backlog === 0 || Date.now() - t0 > 10000) finish(); }, 50);
    }, 30);
  });
  for (const s of ['SIGHUP', 'SIGINT', 'SIGPIPE']) process.on(s, () => {});
  process.on('SIGTERM', kill);
}
