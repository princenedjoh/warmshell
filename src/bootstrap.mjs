// Reaches the server over the user's own ssh, installs the server part if it is missing, and starts it.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { MARK, VERSION } from './proto.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

function ownFiles() {
  return ['package.json', ...readdirSync(join(ROOT, 'src')).filter((f) => f.endsWith('.mjs')).sort().map((f) => 'src/' + f)]
    .map((f) => [f, readFileSync(join(ROOT, f))]);
}
/** Version plus a fingerprint of the code, so both sides always run exactly the same thing. */
export function buildId() {
  const h = createHash('sha256');
  for (const [f, d] of ownFiles()) h.update(f + '\0' + d.length + '\0').update(d);
  return `${VERSION}-${h.digest('hex').slice(0, 10)}`;
}
export function tarball() {
  const out = [];
  for (const [f, d] of ownFiles()) {
    const h = Buffer.alloc(512);
    h.write('package/' + f, 0); h.write('0000644\0', 100); h.write('0000000\0', 108); h.write('0000000\0', 116);
    h.write(d.length.toString(8).padStart(11, '0') + '\0', 124); h.write('00000000000\0', 136);
    h.write('        ', 148); h.write('0', 156); h.write('ustar\x0000', 257, 'latin1');
    h.write([...h].reduce((a, b) => a + b, 0).toString(8).padStart(6, '0') + '\0 ', 148);
    out.push(h, d, Buffer.alloc((512 - (d.length % 512)) % 512));
  }
  return gzipSync(Buffer.concat([...out, Buffer.alloc(1024)]));
}

// Plain sh, and no single quotes: it is passed inside them.
export const remoteScript = (id) => `umask 077
read -r H
W="\${WARMSHELL_HOME:-$HOME/.warmshell}"; D="$W/lib/${id}"
good() { [ -n "$1" ] && "$1" -e "process.exit(parseInt(process.version.slice(1))>=20?0:1)" </dev/null >/dev/null 2>&1; }
N=$(command -v node)
if ! good "$N"; then N=
  for p in "$HOME"/.nvm/versions/node/*/bin/node "$HOME"/.local/share/fnm/node-versions/*/installation/bin/node "$HOME"/.volta/bin/node "$HOME"/.local/bin/node "$HOME"/bin/node /usr/local/bin/node /opt/homebrew/bin/node /snap/bin/node; do
    [ -x "$p" ] && good "$p" && N="$p"
  done
fi
if [ -z "$N" ]; then p=$("\${SHELL:-sh}" -lic "command -v node" </dev/null 2>/dev/null | tail -n 1); good "$p" && N="$p"; fi
if [ -z "$N" ]; then printf "\\001WARMSHELL {\\"error\\":\\"the server needs Node.js 20 or newer (not found)\\"}\\n"; exit 1; fi
if [ ! -f "$D/ok" ]; then
  printf "\\001WARMSHELL {\\"need\\":\\"install\\"}\\n"
  read -r L; T="$D.tmp$$"; mkdir -p "$T"; head -c "$L" > "$T/warmshell.tgz"
  if (cd "$T" && PATH="$(dirname "$N"):$PATH" npm install --prefix "$T" --omit=dev --ignore-scripts --no-audit --no-fund --no-package-lock ./warmshell.tgz </dev/null >"$T/log" 2>&1 && : > ok); then
    mkdir -p "$W/lib"; [ -f "$D/ok" ] && rm -rf "$T" || mv "$T" "$D"
  else tail -n 15 "$T/log" >&2; printf "\\001WARMSHELL {\\"error\\":\\"installing the server part failed (it needs npm and access to the npm registry)\\"}\\n"; exit 1; fi
fi
export WARMSHELL_HELLO="$H"
exec "$N" "$D/node_modules/warmshell/src/cli.mjs" __serve`;

/**
 * Run the server part and send it `hello`.
 * Resolves { reply, child, rest } once the server has answered. `quiet` is for reconnecting in the background.
 */
export function reach(target, hello, { quiet = false, onInstall } = {}) {
  const script = remoteScript(buildId());
  let cmd, args;
  if (target.host === 'local') { cmd = 'sh'; args = ['-c', script]; } else {
    const [c, ...base] = target.ssh;
    cmd = c;
    args = [...base, '-T', ...(quiet ? ['-o', 'BatchMode=yes', '-o', 'ControlPath=none', '-o', 'ConnectTimeout=15'] : []),
      '-o', 'ServerAliveInterval=15', target.host, `exec sh -c '${script}'`];
  }
  const child = spawn(cmd, args, { stdio: ['pipe', 'pipe', quiet ? 'ignore' : 'inherit'] });
  const done = new Promise((resolve, reject) => {
    let buf = Buffer.alloc(0);
    const mark = Buffer.from(MARK, 'latin1');
    const on = (d) => {
      buf = Buffer.concat([buf, d]);
      for (;;) {
        const i = buf.indexOf(mark), nl = i < 0 ? -1 : buf.indexOf(10, i);
        if (nl < 0) return;
        const msg = JSON.parse(buf.toString('utf8', i + mark.length, nl));
        buf = buf.subarray(nl + 1);
        if (msg.need === 'install') {
          onInstall?.();
          const t = tarball();
          child.stdin.write(t.length + '\n');
          child.stdin.write(t);
          continue;
        }
        child.stdout.off('data', on);
        child.stdout.pause();
        return resolve({ reply: msg, child, rest: buf });
      }
    };
    child.stdout.on('data', on);
    child.stdin.on('error', () => {});
    child.on('error', (e) => reject(e.code === 'ENOENT' ? new Error(`cannot run "${cmd}"`) : e));
    child.on('close', (code) => reject(new Error(target.host === 'local' ? 'could not start' : `ssh could not connect to ${target.host} (exit ${code})`)));
    child.stdin.write(JSON.stringify(hello) + '\n');
  });
  done.child = child;
  return done;
}
