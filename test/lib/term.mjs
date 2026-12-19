// Runs the warmshell client inside a pseudo-terminal and plays the part of the user's terminal app.
import pty from '@lydell/node-pty';
import { fileURLToPath } from 'node:url';
import { Screen } from '../../src/screen.mjs';

export const CLI = fileURLToPath(new URL('../../src/cli.mjs', import.meta.url));
export const SLOW = `${process.execPath} ${fileURLToPath(new URL('./slow-ssh.mjs', import.meta.url))}`;
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export const terms = new Set();

export class Term {
  constructor(args, { cols = 80, rows = 24, env = {}, wrap = [] } = {}) {
    this.s = new Screen(cols, rows, 20000);
    this.waits = []; this.raw = ''; this.exited = false;
    const e = { ...process.env, TERM: 'xterm-256color', SHELL: '/bin/bash', PS1: 'test$ ', ...env };
    for (const k of Object.keys(e)) if (/^(TMUX|CLAUDE|WARMSHELL_SESSION|NODE_TEST)/.test(k)) delete e[k];
    const cmd = [...wrap, process.execPath, CLI, ...args];
    this.p = pty.spawn(cmd[0], cmd.slice(1), { cols, rows, env: e, name: 'xterm-256color', cwd: '/' });
    this.p.onData((d) => { this.raw += d; this.s.write(d); this.check(); });
    terms.add(this);
    this.p.onExit(() => { terms.delete(this); this.exited = true; this.check(); });
    this.s.t.onData((d) => this.p.write(d));
  }
  check() { this.waits = this.waits.filter((w) => !w()); }
  type(d) { this.p.write(d); }
  row(y = this.s.y) { const b = this.s.t.buffer.active; return b.getLine(b.baseY + y)?.translateToString(true) ?? ''; }
  view() { return Array.from({ length: this.s.rows }, (_, y) => this.row(y)); }
  /** Everything including scrollback. */
  all() { const b = this.s.t.buffer.normal; return Array.from({ length: b.length }, (_, y) => b.getLine(y).translateToString(true)); }
  until(fn, ms = 15000, what = fn) {
    const t0 = performance.now();
    return new Promise((res, rej) => {
      if (fn(this)) return res(0);
      const t = setTimeout(() => { done = true; rej(new Error(`timed out waiting for ${what}\n--- screen ---\n${this.view().join('\n').trimEnd()}`)); }, ms);
      let done = false;
      this.waits.push(() => { if (done) return true; if (!fn(this)) return false; done = true; clearTimeout(t); res(performance.now() - t0); return true; });
    });
  }
  kill() { try { this.p.kill('SIGHUP'); } catch {} }
}
