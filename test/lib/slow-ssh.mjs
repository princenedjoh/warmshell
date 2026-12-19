// Stands in for ssh: runs the remote command here, with every byte delayed by SLOW_MS each way.
import { spawn } from 'node:child_process';
const ms = Number(process.env.SLOW_MS || 0);
const c = spawn('sh', ['-c', process.argv.at(-1)], { stdio: ['pipe', 'pipe', 'inherit'] });
process.stdin.on('data', (d) => setTimeout(() => c.stdin.write(d), ms));
process.stdin.on('end', () => setTimeout(() => c.stdin.end(), ms));
c.stdout.on('data', (d) => setTimeout(() => process.stdout.write(d), ms));
c.stdin.on('error', () => {});
process.stdout.on('error', () => process.exit());
c.on('close', (code) => setTimeout(() => process.exit(code ?? 1), ms + 20));
process.on('SIGTERM', () => { c.kill(); process.exit(); });
