import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { Boundary } from '../src/boundary.mjs';
import { KeyParser } from '../src/keys.mjs';
import { Screen } from '../src/screen.mjs';
import { Predictor } from '../src/predict.mjs';
import { Conn } from '../src/conn.mjs';
import { Sealer } from '../src/links.mjs';

const text = (s) => { const b = s.t.buffer.active; return Array.from({ length: b.length }, (_, y) => b.getLine(y).translateToString(true)); };

test('boundary: never cuts inside a character, an escape sequence or a synchronized update', () => {
  const cut = (x) => new Boundary().scan(Buffer.from(x));
  assert.equal(cut('abc'), 3);
  assert.equal(cut('abc\x1b[3'), 3);
  assert.equal(cut('ab\x1b]0;title'), 2);
  assert.equal(cut('ab\x1b]0;title\x07c'), 13);
  assert.equal(cut('a\x1b[?2026hxyz'), 1);
  assert.equal(cut('a\x1b[?2026hxyz\x1b[?2026l'), 20);
  assert.equal(new Boundary().scan(Buffer.from('a❯').subarray(0, 3)), 1);
  const b = new Boundary();
  assert.equal(b.scan(Buffer.from('\x1b[')), 0);
  assert.equal(b.scan(Buffer.from('1')), -1);
  assert.equal(b.scan(Buffer.from('mx')), 2);
});

test('keys: every byte is kept and sorted into the right kind', () => {
  const k = new KeyParser();
  const kinds = (x) => k.push(Buffer.from(x)).map((e) => e.kind);
  assert.deepEqual(kinds('aé\x7f\r'), ['char', 'char', 'bs', 'line']);
  assert.deepEqual(kinds('\x1b[D\x1bOC\x1b[A\x1b[I\x1b[<0;1;1M\x1b[?62c'), ['left', 'right', 'line', 'none', 'none', 'none']);
  assert.deepEqual(kinds('\x1b]11;rgb:0/0/0\x1b\\x'), ['none', 'char']);
  assert.deepEqual(kinds('\x1b[200~ab'), ['paste', 'paste']);
  assert.deepEqual(kinds('c\x1b[20'), ['paste']);
  assert.deepEqual(kinds('1~d'), ['paste', 'char']);
  assert.deepEqual(kinds('漢'), ['wide']);
  assert.deepEqual(kinds('\x1e.'), ['detach']);
  assert.deepEqual(kinds('\x1b[94;5u'), []);
  assert.deepEqual(kinds('d'), ['detach']);
  assert.deepEqual(kinds('\x1b['), []);
  assert.deepEqual(kinds('D'), ['left']);
});

test('screen: a repaint reproduces text, colours, history, cursor and modes', () => {
  const a = new Screen(20, 5, 100);
  for (let i = 0; i < 12; i++) a.write(`\x1b[3${i % 8}mline ${i}\x1b[0m\r\n`);
  a.write('a long line that wraps past the edge\r\n\x1b[?2004h\x1b[?1006h\x1b[>5u\x1b[1;44mtail ✨漢');
  const b = new Screen(20, 5, 100);
  b.write(a.repaint('all'));
  assert.deepEqual(text(b), text(a));
  assert.deepEqual([b.x, b.y, b.modes, b.kitty.normal], [a.x, a.y, a.modes, a.kitty.normal]);
  assert.ok(b.pen.isBold() && b.pen.getBgColor() === 4);
  const wrapped = text(a).findIndex((l) => l.startsWith('a long'));
  assert.ok(b.normal.lines.get(wrapped + 1).isWrapped);
});

test('screen: after a gap, only the missing lines are sent, also from a full-screen program', () => {
  const a = new Screen(20, 4, 100), b = new Screen(20, 4, 100);
  const both = (d) => { a.write(d); b.write(d); };
  for (let i = 0; i < 10; i++) both(`one ${i}\r\n`);
  const m = a.mark();
  for (let i = 0; i < 10; i++) a.write(`two ${i}\r\n`);
  a.write('\x1b[?1049h\x1b[Hfull screen');
  b.write(a.repaint(m));
  assert.ok(b.alt);
  assert.equal(b.rowText().trim(), 'full screen');
  a.write('\x1b[?1049l'); b.write('\x1b[?1049l');
  assert.deepEqual(text(b), text(a));
  assert.deepEqual([b.x, b.y], [a.x, a.y]);
});

test('screen: a full last column keeps its pending wrap', () => {
  const a = new Screen(10, 3, 10), b = new Screen(10, 3, 10);
  a.write('0123456789');
  b.write(a.repaint('all'));
  a.write('X'); b.write('X');
  assert.deepEqual(text(b), text(a));
});

// A program (readline-like) that echoes after a delay, and a "real terminal" that sees output plus our drawing.
function rig(prompt, mode = 'always') {
  const s = new Screen(40, 5, 10), real = new Screen(40, 5, 10), g = new Predictor(s, mode), kp = new KeyParser();
  let sent = 0, now = 0;
  const r = {
    s, real, g,
    type(x) { for (const k of kp.push(Buffer.from(x))) { sent += k.bytes.length; g.key(k, sent); } real.write(g.draw()); return sent; },
    server(d, written, settled = 0) { const u = g.undo(); s.write(d); g.update(written, settled, now); real.write(u + d + g.draw()); },
    wait(ms) { now += ms; g.update(g.written, g.settled, now); real.write(g.draw()); },
    line: () => real.rowText().trimEnd(), x: () => real.x,
  };
  r.server(prompt, 0);
  return r;
}

test('predict: typing, backspace and arrows show at once at a prompt, and survive the echo', () => {
  const r = rig('me$ ');
  r.type('helo'); assert.equal(r.line(), 'me$ helo');
  r.type('\x1b[D'); r.type('l'); assert.equal(r.line(), 'me$ hello'); assert.equal(r.x(), 8);
  r.type('\x7f'); assert.equal(r.line(), 'me$ helo');
  r.server('h', 1); r.server('elo', 4); assert.equal(r.line(), 'me$ helo'); assert.equal(r.x(), 7);
  r.server('\b', 7, 7); r.server('lo\b', 8, 8); r.server('\b\blo\x1b[K\b\b', 9, 9);
  r.wait(1000);
  assert.equal(r.line(), r.s.rowText().trimEnd()); assert.equal(r.x(), r.s.x); assert.equal(r.g.stats.wrong, 0);
});

test('predict: nothing is drawn at a password question', () => {
  const r = rig('Password: ');
  const before = r.real.rowText();
  r.type('secret'); assert.equal(r.real.rowText(), before);
  r.server('', 6, 6); r.wait(400); r.type('x'); assert.equal(r.real.rowText(), before);
});

test('predict: a password question after a trusted prompt stays hidden, including type-ahead', () => {
  const r = rig('me$ ');
  r.type('su'); r.type('\r'); r.type('hunter2');
  assert.equal(r.line(), 'me$ su');
  r.server('su', 2); r.server('\r\nPassword: ', 3); r.server('', 10, 10);
  r.type('zz'); r.wait(50);
  assert.equal(r.line(), 'Password:');
});

test('predict: a wrong guess is removed quietly and drawing stops until one is right', () => {
  const r = rig('me$ ');
  r.type('abc'); assert.equal(r.line(), 'me$ abc');
  r.server('', 3, 3); r.wait(300);
  assert.equal(r.line(), 'me$'); assert.equal(r.x(), 4);
  r.type('d'); assert.equal(r.line(), 'me$');
  r.server('d', 4, 4); r.type('e'); assert.equal(r.line(), 'me$ de');
});

test('predict: colours set by the program are not disturbed', () => {
  const r = rig('me$ \x1b[31m');
  r.type('ab');
  assert.ok(r.real.pen.isFgPalette() && r.real.pen.getFgColor() === 1);
});

test('predict: grey placeholder text disappears when typing over it', () => {
  const r = rig('❯ \x1b[2mTry "edit a file"\x1b[0m\x1b[3G');
  r.type('h'); assert.equal(r.line(), '❯ h');
});

test('conn: delivers everything in order over a link that loses, delays and reorders packets', { timeout: 60000 }, async () => {
  const got = [];
  let total = 0, done;
  const finished = new Promise((r) => { done = r; });
  const big = randomBytes(400000);
  const a = new Conn({ onData() {} });
  const b = new Conn({ onData: (d) => { got.push(d); total += d.length; if (total >= big.length) done(); } });
  const wire = (to) => { const l = { reliable: false, kind: 'udp', send: (p) => { if (Math.random() > 0.1) setTimeout(() => to().receive(p, back(to)), 15 + Math.random() * 15); } }; return l; };
  const la = wire(() => b), lb = wire(() => a);
  const back = (to) => (to() === b ? lb : la);
  a.setLink(la); b.setLink(lb);
  for (let i = 0; i < big.length; i += 10000) a.write(big.subarray(i, i + 10000));
  await finished;
  assert.ok(Buffer.concat(got).equals(big));
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(a.backlog, 0);
  a.destroy(); b.destroy();
});

test('sealer: opens only untouched packets from the other side', () => {
  const key = randomBytes(32), id = randomBytes(8), c = new Sealer(key, id, false), s = new Sealer(key, id, true);
  const p = Buffer.concat([Buffer.from([0, 0, 0, 0, 0, 7]), Buffer.from('hello')]), w = c.seal(p);
  assert.ok(s.open(w).equals(p));
  assert.equal(c.open(w), null);
  for (const i of [0, 13, 15, w.length - 1]) { const x = Buffer.from(w); x[i] ^= 1; assert.equal(s.open(x), null); }
});

test('fuzz: whatever we draw, the real terminal ends up identical to the server screen', () => {
  let seed = 7;
  const rnd = (n) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return (seed >> 8) % n; };
  const bits = ['hello', ' ', 'x', '\r\n', '\x1b[31m', '\x1b[0m', '\x1b[K', '\x1b[2D', '\x1b[3C', '\x1b[A', '❯ ', '漢字', '✨', '\x1b[1;7m', '\x1b[?25l', '\x1b[?25h', '\x1b[2J\x1b[H', '\x1b7', '\x1b8', '\x1b[?1049h', '\x1b[?1049l', 'me$ ', '\x1b[2;4r', '\x1b[r', '\x1b[L', '\x1b[48;5;9m', '0123456789012345678901234567890123456789'];
  const typed = ['a', 'b', ' ', '\x7f', '\x1b[D', '\x1b[C', '\r', '漢', '\x1b', 'é'];
  for (let round = 0; round < 150; round++) {
    const s = new Screen(30, 6, 50), real = new Screen(30, 6, 50), g = new Predictor(s, 'always'), kp = new KeyParser(), b = new Boundary();
    let held = Buffer.alloc(0), sent = 0, done = 0, now = 0;
    const feed = (d) => {
      const cut = b.scan(d);
      if (cut < 0) { held = Buffer.concat([held, d]); return; }
      const ready = Buffer.concat([held, d.subarray(0, cut)]); held = Buffer.from(d.subarray(cut));
      const u = g.undo(); s.write(ready); g.update(done, done, now);
      real.write(Buffer.concat([Buffer.from(u), ready, Buffer.from(g.draw())]));
    };
    for (let i = 0; i < 60; i++) {
      now += rnd(200);
      if (rnd(2)) { for (const k of kp.push(Buffer.from(typed[rnd(typed.length)]))) { sent += k.bytes.length; g.key(k, sent); } real.write(g.draw()); } else {
        if (rnd(2)) done = sent;
        let out = Buffer.from(Array.from({ length: 1 + rnd(4) }, () => bits[rnd(bits.length)]).join(''));
        while (out.length) { const n = 1 + rnd(out.length); feed(out.subarray(0, n)); out = out.subarray(n); }
      }
    }
    feed(Buffer.from('\x1b[0m')); real.write(g.undo());
    assert.deepEqual(text(real), text(s), `round ${round}`);
    assert.deepEqual([real.x, real.y, real.alt], [s.x, s.y, s.alt], `round ${round}`);
    const c = new Screen(30, 6, 50); c.write(s.repaint('all'));
    assert.deepEqual(text(c).map((l) => l.trimEnd()).join('\n').trimEnd(), text(s).map((l) => l.trimEnd()).join('\n').trimEnd(), `repaint, round ${round}`);
    assert.deepEqual([c.x, c.y], [s.x, s.y], `repaint cursor, round ${round}`);
  }
});

test('predict: after a resize or Tab, typing on a known prompt line is still instant', () => {
  const r = rig('me$ ');
  r.type('ab'); r.server('ab', 2, 2);
  r.type('\t'); r.server('cd', 3, 3);
  r.type('e'); assert.equal(r.line(), 'me$ abcde');
  r.type('\x7f\x7f'); assert.equal(r.line(), 'me$ abc');
});
