// Commands that run on the server, started by the client over SSH: find or start a session and pipe to it.
import net from 'node:net';
import { spawn } from 'node:child_process';
import { readdirSync, unlinkSync, openSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MARK, PROTO, VERSION, validName } from './proto.mjs';
import { RUN, HOME, ensureDirs, sockPath } from './paths.mjs';

const CLI = fileURLToPath(new URL('./cli.mjs', import.meta.url));
const say = (o) => process.stdout.write(MARK + JSON.stringify(o) + '\n');

function connect(name) {
  return new Promise((res, rej) => {
    const s = net.connect(sockPath(name));
    s.once('connect', () => { s.off('error', rej); res(s); });
    s.once('error', rej);
  });
}
/** Send one JSON line, get one back. Resolves {reply, rest}. */
function ask(s, o) {
  return new Promise((res, rej) => {
    let buf = Buffer.alloc(0);
    const on = (d) => {
      buf = Buffer.concat([buf, d]);
      const nl = buf.indexOf(10);
      if (nl < 0) return;
      s.off('data', on); s.pause();
      res({ reply: JSON.parse(buf.toString('utf8', 0, nl)), rest: buf.subarray(nl + 1) });
    };
    s.on('data', on);
    s.once('error', rej);
    s.once('close', () => rej(new Error('the session closed the connection')));
    s.write(JSON.stringify(o) + '\n');
  });
}

async function start(hello) {
  ensureDirs();
  const log = openSync(join(HOME, 'daemon.log'), 'a', 0o600);
  const { key, connId, ...rest } = hello; // the daemon gets these over its socket, not its environment
  const child = spawn(process.execPath, [CLI, '__daemon', hello.session], {
    detached: true, stdio: ['ignore', log, log], cwd: '/',
    env: { ...process.env, WARMSHELL_HELLO: JSON.stringify(rest) },
  });
  child.unref();
  let dead = false;
  child.once('exit', () => { dead = true; });
  for (let i = 0; i < 200; i++) {
    await new Promise((r) => setTimeout(r, 25));
    try { return await connect(hello.session); } catch { if (dead && i > 20) break; }
  }
  throw new Error(`could not start the session (see ${join(HOME, 'daemon.log')} on the server)`);
}

export async function serve() {
  const hello = JSON.parse(process.env.WARMSHELL_HELLO);
  delete process.env.WARMSHELL_HELLO;
  try {
    if (hello.op === 'ls') return say({ ok: true, proto: PROTO, version: VERSION, sessions: await list() });
    if (!validName(hello.session)) throw new Error('bad session name');
    if (hello.op === 'kill') return say({ ok: await killSession(hello.session) });
    let s;
    try { s = await connect(hello.session); } catch (e) {
      if (hello.op === 'resume') return say({ error: 'gone' });
      if (hello.create === false) return say({ error: `no session called "${hello.session}"` });
      if (e.code === 'ECONNREFUSED') unlinkSync(sockPath(hello.session)); // left over from a crash or reboot
      s = await start(hello);
    }
    const { reply, rest } = await ask(s, hello);
    say(reply);
    if (!reply.ok) return s.end();
    if (rest.length) process.stdout.write(rest);
    process.stdout.on('error', () => process.exit());
    s.pipe(process.stdout); process.stdin.pipe(s);
    s.on('close', () => process.exit()); s.on('error', () => process.exit());
    process.stdin.on('close', () => process.exit());
  } catch (e) { say({ error: e.message }); process.exitCode = 1; }
}

export async function list() {
  let files = [];
  try { files = readdirSync(RUN).filter((f) => f.endsWith('.sock')); } catch {}
  const all = await Promise.all(files.map(async (f) => {
    try { const s = await connect(f.slice(0, -5)); const { reply } = await ask(s, { op: 'info' }); s.destroy(); return reply; } catch { return null; }
  }));
  return all.filter(Boolean).sort((a, b) => a.created - b.created);
}
export async function killSession(name) {
  try { const s = await connect(name); await ask(s, { op: 'kill' }); s.destroy(); return true; } catch { return false; }
}
