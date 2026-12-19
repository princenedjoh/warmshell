#!/usr/bin/env node
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { VERSION, PROTO, validName } from './proto.mjs';
import { HOME, ensureDirs } from './paths.mjs';

const HELP = `warmshell ${VERSION}: a remote terminal that feels local over slow connections

  warmshell <host> [session]          open a session (default "main"), creating it if needed
  warmshell attach <session> [host]   open an existing session
  warmshell ls [host]                 list sessions
  warmshell kill <session> [host]     end a session

<host> is anything ssh accepts (user@server or a name from ~/.ssh/config). Where it is optional,
the last host you used is taken. "local" means this machine.

To leave a session running: close the window, or press Ctrl-^ then "."

Options
  -p, -i, -J, -F, -o <value>   passed to ssh
  --ssh "<command>"            use this ssh command
  --predict auto|always|never  when to show typing before the server answers (default auto)
  --history <lines>            past lines to fetch when opening a session (default 5000)
  --no-udp                     stay on SSH only
  -h, --help   -v, --version
`;

const file = join(HOME, 'client.json');
function load() { try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return {}; } }
function remember(target) {
  if (target.host === 'local') return;
  try { ensureDirs(); writeFileSync(file, JSON.stringify({ host: target.host, ssh: target.ssh }) + '\n', { mode: 0o600 }); } catch {}
}
const age = (ms) => { const m = Math.floor(ms / 60000); return m < 1 ? 'just now' : m < 60 ? `${m}m` : m < 2880 ? `${Math.floor(m / 60)}h` : `${Math.floor(m / 1440)}d`; };
const clean = (s) => String(s ?? '').replace(/[\x00-\x1f\x7f-\x9f]/g, '');

async function main(argv) {
  if (argv[0] === '__serve') return (await import('./remote.mjs')).serve();
  if (argv[0] === '__daemon') return (await import('./daemon.mjs')).runDaemon(JSON.parse(process.env.WARMSHELL_HELLO));

  const pos = [], ssh = ['ssh'], opt = {};
  let customSsh = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const value = () => { if (++i >= argv.length) throw new Error(`${a} needs a value`); return argv[i]; };
    if (a === '-h' || a === '--help') return void process.stdout.write(HELP);
    else if (a === '-v' || a === '--version') return void console.log(VERSION);
    else if (/^-[piJFo]$/.test(a)) { ssh.push(a, value()); customSsh = true; } else if (a === '--ssh') { ssh.splice(0, 1, ...value().split(/\s+/).filter(Boolean)); customSsh = true; } else if (a === '--no-udp') opt.udp = false;
    else if (a === '--predict') { opt.predict = value(); if (!['auto', 'always', 'never'].includes(opt.predict)) throw new Error('--predict takes auto, always or never'); } else if (a === '--history') { opt.history = Number(value()); if (!(opt.history >= 0)) throw new Error('--history takes a number'); } else if (a.startsWith('-')) throw new Error(`unknown option ${a} (try --help)`);
    else pos.push(a);
  }
  if (!pos.length) return void process.stdout.write(HELP);
  const last = load();
  const pick = (host) => {
    if (host) return { host, ssh: customSsh || host !== last.host || !Array.isArray(last.ssh) ? ssh : last.ssh };
    if (!last.host) throw new Error('which host? Nothing has been opened from this machine yet');
    return { host: last.host, ssh: customSsh ? ssh : last.ssh || ssh };
  };
  const name = (n) => { if (!validName(n)) throw new Error('session names use letters, numbers, ".", "_" and "-" (40 at most)'); return n; };
  const call = async (target, hello) => {
    const { reach } = await import('./bootstrap.mjs');
    const { reply, child } = await reach(target, { proto: PROTO, ...hello });
    child.kill();
    if (reply.error) throw new Error(reply.error);
    return reply;
  };

  if (pos[0] === 'ls') {
    const target = pos[1] || last.host ? pick(pos[1]) : { host: 'local', ssh };
    const { sessions } = await call(target, { op: 'ls' });
    if (!sessions.length) return void console.log(`no sessions on ${target.host}`);
    for (const s of sessions) console.log(`${s.name.padEnd(20)} ${(s.attached ? 'open' : 'waiting').padEnd(8)} ${age(Date.now() - s.created).padEnd(9)} ${clean(s.title)}`);
    return;
  }
  if (pos[0] === 'kill') {
    if (!pos[1]) throw new Error('which session? warmshell kill <session> [host]');
    const target = pick(pos[2]);
    const r = await call(target, { op: 'kill', session: name(pos[1]) });
    if (!r.ok) throw new Error(`no session called "${pos[1]}" on ${target.host}`);
    return void console.log(`ended "${pos[1]}" on ${target.host}`);
  }
  let target, session;
  if (pos[0] === 'attach') {
    if (!pos[1]) throw new Error('which session? warmshell attach <session> [host]');
    session = name(pos[1]); target = pick(pos[2]); opt.create = false;
  } else { target = pick(pos[0]); session = name(pos[1] || 'main'); }
  if (target.host.startsWith('-')) throw new Error('bad host');
  if (process.env.WARMSHELL_SESSION && target.host === 'local') throw new Error('already inside a warmshell session');
  const { attach } = await import('./client.mjs');
  const { code, message } = await attach(target, session, { ...opt, onOpen: () => remember(target) });
  if (message) process.stderr.write(`[warmshell] ${message}\n`);
  process.exit(code);
}

main(process.argv.slice(2)).catch((e) => { process.stderr.write(`warmshell: ${e.message}\n`); process.exit(1); });
