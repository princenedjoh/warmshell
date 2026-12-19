import { homedir } from 'node:os';
import { join } from 'node:path';
import { mkdirSync, chmodSync } from 'node:fs';

export const HOME = process.env.WARMSHELL_HOME || join(homedir(), '.warmshell');
export const RUN = join(HOME, 'run');
export const sockPath = (name) => join(RUN, name + '.sock');
export function ensureDirs() {
  mkdirSync(RUN, { recursive: true, mode: 0o700 });
  chmodSync(HOME, 0o700); chmodSync(RUN, 0o700);
}
