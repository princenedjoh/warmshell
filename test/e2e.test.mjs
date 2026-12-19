// The real client and server on this machine, through a stand-in for ssh that adds 200 ms each way.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { Term, terms, SLOW, CLI, sleep } from './lib/term.mjs';

const home = mkdtempSync(tmpdir() + '/ws');
const env = { WARMSHELL_HOME: home, SLOW_MS: '200', HOME: home, SHELL: '/bin/bash', BASH_SILENCE_DEPRECATION_WARNING: '1' };
const cli = (...a) => execFileSync(process.execPath, [CLI, '--ssh', SLOW, ...a], { env: { ...process.env, ...env }, encoding: 'utf8' });
const open = (name, ...extra) => new Term(['--ssh', SLOW, '--no-udp', ...extra, 'fake', name], { env, cols: 140 });
const prompt = (t) => /[$#] $/.test(t.s.rowText(t.s.x));
after(() => {
  for (const t of terms) t.kill();
  try { cli('kill', 'one', 'fake'); } catch {}
  try { process.stderr.write(readFileSync(home + '/daemon.log', 'utf8')); } catch {}
  rmSync(home, { recursive: true, force: true });
  setTimeout(() => process.exit(), 500); // a failed test must not leave the run hanging
});

test('end to end', { timeout: 120000 }, async () => {
  const t = open('one');
  await t.until(prompt, 60000, 'prompt');
  await sleep(1200);
  let worst = 0;
  for (const c of 'echo warm') {
    const x = t.s.x;
    t.type(c);
    worst = Math.max(worst, await t.until((u) => u.s.x === x + 1, 5000, c));
    await sleep(60);
  }
  assert.ok(worst < 150, `typing took ${worst} ms on a 400 ms link`);
  t.type('\r');
  await t.until((u) => u.all().includes('warm'), 5000, 'output');
  t.type('seq 1 2000\r');
  await t.until((u) => u.all().includes('2000') && prompt(u), 10000, 'seq');
  await sleep(600);
  const all = new Set(t.all());
  for (let i = 1; i <= 2000; i++) assert.ok(all.has(String(i)), `line ${i} is in local scrollback`);

  assert.match(cli('ls', 'fake'), /^one +open/m);
  t.type('\x1e.');
  await t.until((u) => u.exited, 5000, 'detach');

  const u = open('one');
  await u.until((v) => v.all().includes('2000') && prompt(v), 15000, 'same screen again');
  assert.ok(u.all().includes('warm') && u.all().includes('1'), 'history is back');

  const v = open('one'); // a second window takes over
  await u.until((w) => w.exited, 15000, 'first window lets go');
  assert.ok(u.raw.includes('opened in another window'));
  await v.until(prompt, 5000, 'second window');
  v.type('exit\r');
  await v.until((w) => w.exited, 10000, 'session end');
  assert.ok(v.raw.includes('ended'));
  assert.match(cli('ls', 'fake'), /no sessions/);
});
