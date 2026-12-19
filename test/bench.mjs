// Measures warmshell over the slow lab network. First: test/lab.sh up 250 [loss]. Then:
//   node test/bench.mjs "<ssh command>" <host> [scenario...]
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Term, CLI, sleep } from './lib/term.mjs';

const [ssh, host, ...want] = process.argv.slice(2);
const HOME = process.env.BENCH_HOME || mkdtempSync(tmpdir() + '/wsbench');
const lab = (...a) => execFileSync(fileURLToPath(new URL('./lab.sh', import.meta.url)), a, { stdio: 'ignore' });
const env = { WARMSHELL_HOME: HOME, PATH: process.env.PATH, TERM: 'xterm-256color', HOME: process.env.HOME };
const wrap = ['sudo', 'ip', 'netns', 'exec', 'wslab', 'sudo', '-u', process.env.USER || 'ubuntu', 'env', ...Object.entries(env).map(([k, v]) => `${k}=${v}`)];
const open = (name, extra = [], o = {}) => new Term(['--ssh', ssh, ...extra, host, name], { env, wrap, cols: 100, rows: 30, ...o });
const prompt = (t) => /[$#] $/.test(t.s.rowText(t.s.x));
const stat = (a) => { const s = [...a].sort((x, y) => x - y); const q = (p) => s[Math.min(s.length - 1, Math.floor(p * s.length))].toFixed(1); return `median ${q(0.5)}  p95 ${q(0.95)}  max ${q(1)} ms (n=${s.length})`; };
const log = (n, ...a) => console.log(`[${n}]`, ...a);
async function typeTimed(t, text, gap = 90) {
  const times = [];
  for (const c of text) {
    const x = t.s.x, t0 = performance.now();
    t.type(c);
    await t.until((u) => u.s.x === x + 1 && (c === ' ' || u.s.cell(x).getChars() === c), 8000, `"${c}"`);
    times.push(performance.now() - t0);
    await sleep(gap);
  }
  return times;
}
const missing = (t, n, tag = '') => { const a = new Set(t.all()); let m = 0; for (let i = 1; i <= n; i++) if (!a.has(tag + i)) m++; return m; };

const S = {
  async typing() {
    const t0 = performance.now(), t = open('typing');
    await t.until(prompt, 40000, 'prompt');
    log('typing', `connected in ${((performance.now() - t0) / 1000).toFixed(1)} s`);
    await sleep(2500);
    let times = [];
    for (let i = 0; i < 3; i++) {
      times = times.concat(await typeTimed(t, 'echo the quick brown fox'));
      t.type('\x7f\x7f\x7f\x7f'); await sleep(50);
      if (!t.row().trimEnd().endsWith("brown")) log('typing', 'FAIL backspace', t.row());
      await sleep(1200);
      if (!t.row().trimEnd().endsWith("brown")) log('typing', 'FAIL after settle', t.row());
      t.type('\r'); await t.until((u) => prompt(u) && u.all().filter((l) => l === 'the quick brown').length === i + 1, 8000, 'output');
      await sleep(700);
    }
    log('typing', stat(times));
    t.kill();
  },
  async plainssh() {
    const t = open('x'); t.kill();
    const { default: pty } = await import('@lydell/node-pty');
    const [c, ...a] = [...wrap, ...ssh.split(' '), '-tt', host];
    const p = pty.spawn(c, a, { cols: 100, rows: 30 });
    let buf = ''; p.onData((d) => { buf += d; });
    while (!/\$ $/.test(buf)) await sleep(50);
    const times = [];
    for (const ch of 'echohello') { buf = ''; const t0 = performance.now(); p.write(ch); while (!buf.includes(ch)) await sleep(1); times.push(performance.now() - t0); }
    log('plainssh', stat(times)); p.kill();
  },
  async scroll() {
    const t = open('scroll'); await t.until(prompt, 40000, 'prompt'); await sleep(2000);
    t.type("for i in $(seq 1 400); do echo L$i; sleep 0.005; done; echo do''ne\r");
    await t.until((u) => u.all().includes('done'), 20000, 'loop'); await sleep(300);
    log('scroll', 'live lines missing:', missing(t, 400, 'L'));
    const ms = await (t.type("seq 1 5000; echo fi''n\r"), t.until((u) => u.all().includes('fin'), 30000, 'seq'));
    await sleep(800);
    log('scroll', `5000 lines in ${(ms / 1000).toFixed(1)} s, missing:`, missing(t, 5000));
    t.kill();
  },
  async flood() {
    const t = open('flood'); await t.until(prompt, 40000, 'prompt'); await sleep(2000);
    t.type('yes "$(seq 1 20 | tr "\\n" " ")"\r'); await sleep(5000);
    t.type('\x03'); const ms = await t.until(prompt, 30000, 'prompt after Ctrl-C');
    log('flood', `Ctrl-C to prompt: ${(ms / 1000).toFixed(1)} s`);
    t.type('echo al""ive\r'); await t.until((u) => u.all().includes('alive'), 8000, 'alive'); t.kill();
  },
  async password() {
    const t = open('password'); await t.until(prompt, 40000, 'prompt'); await sleep(2000);
    t.type('read -s -p "Password: " x; echo; echo ok-$x\r'); await t.until((u) => /Password: $/.test(u.s.rowText(u.s.x)), 8000, 'question');
    const from = t.raw.length;
    for (const c of 'hunter2') { t.type(c); await sleep(80); }
    await sleep(1500);
    log('password', /[hunter]{2}/.test(t.raw.slice(from).replace(/\x1b\[[^a-zA-Z]*[a-zA-Z]/g, '')) ? 'FAIL leaked' : 'never shown');
    t.type('\r'); await t.until((u) => u.all().includes('ok-hunter2'), 8000, 'ok'); t.kill();
  },
  async vim() {
    const t = open('vim'); await t.until(prompt, 40000, 'prompt'); await sleep(2000);
    t.type('vi -u NONE /tmp/wsbench-none\r'); await t.until((u) => u.s.alt, 8000, 'vi'); await sleep(800);
    t.type('i'); await sleep(900); t.type('h'); await sleep(1300);
    const times = await typeTimed(t, 'ello world');
    log('vim', stat(times));
    t.type('\x1b'); await sleep(1300); t.type('0'); await sleep(900); t.type('x'); await sleep(1300);
    log('vim', t.row(0) === 'ello world' && t.s.x === 0 ? 'screen correct' : 'FAIL ' + JSON.stringify([t.row(0), t.s.x]));
    t.type(':q!\r'); await t.until((u) => !u.s.alt && prompt(u), 8000, 'leave vi'); t.kill();
  },
  async claude() {
    const t = open('claude'); await t.until(prompt, 40000, 'prompt'); await sleep(1500);
    t.type(`cd ${fileURLToPath(new URL('..', import.meta.url))} && DISABLE_AUTOUPDATER=1 claude\r`);
    await t.until((u) => /❯\s$/.test(u.s.rowText(u.s.x)), 30000, 'Claude Code'); await sleep(2500);
    log('claude', t.s.alt ? 'FAIL full-screen view' : 'prints normally (scrolling is local)');
    const times = await typeTimed(t, 'hello there, this is typed');
    const now = t.view().join('\n'); await sleep(1500);
    log('claude', stat(times), t.row().includes('hello there, this is typed') ? 'text correct' : 'FAIL ' + t.row());
    for (let i = 0; i < 5; i++) { t.type('\x1b[D'); await sleep(40); }
    t.type('X'); await sleep(40); const quick = t.row(); await sleep(1500);
    log('claude', quick === t.row() && quick.includes('is Xtyped') ? 'mid-line edit correct' : `FAIL mid-line ${quick} / ${t.row()}`);
    t.type('\x03'); await sleep(900); t.type('\x03'); await sleep(50); t.type('\x03'); await sleep(1500); t.kill();
  },
  async outage(sshOnly) {
    const n = sshOnly ? 'outage-ssh' : 'outage';
    if (sshOnly) lab('noudp');
    const t = open(n); await t.until(prompt, 40000, 'prompt'); await sleep(3000);
    t.type('for i in $(seq 1 200); do echo N$i; sleep 0.05; done\r'); await sleep(2500);
    lab('cut'); await sleep(13500); lab('roam'); lab('heal'); if (sshOnly) lab('noudp');
    const ms = await t.until((u) => u.all().includes('N200'), 40000, 'catch up after outage'); await sleep(500);
    log(n, `14 s offline with a new IP address: caught up in ${(ms / 1000).toFixed(1)} s, missing:`, missing(t, 200, 'N'));
    log(n, 'typing after', stat(await typeTimed(t, 'echo back'))); t.kill();
    lab('udp'); lab('home');
  },
  outagessh: () => S.outage(true),
  async noudp() {
    lab('noudp');
    const t = open('noudp'); await t.until(prompt, 40000, 'prompt'); await sleep(2500);
    log('noudp', stat(await typeTimed(t, 'echo over ssh only'))); t.kill(); lab('udp');
  },
};
const names = want.length ? want : Object.keys(S);
// Names joined with + run at the same time.
for (const group of names) await Promise.all(group.split('+').map((n) => S[n]().catch((e) => { log(n, 'FAIL', e.message); process.exitCode = 1; })));
// Clean up: end the sessions this run started.
try {
  for (const f of readdirSync(HOME + '/run')) if (f.endsWith('.sock')) execFileSync(process.execPath, [CLI, 'kill', f.slice(0, -5), 'local'], { env: { ...process.env, WARMSHELL_HOME: HOME }, stdio: 'ignore' });
  await sleep(3500);
  if (!process.env.BENCH_HOME) rmSync(HOME, { recursive: true, force: true });
} catch {}
process.exit();
