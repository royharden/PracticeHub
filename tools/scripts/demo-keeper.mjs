// Background parent of one demo launch: `node demo-keeper.mjs <pipe> <script> [args...]`.
// It keeps the launcher's stdin, so `pnpm demo:stop` can ask for the launcher's own foreground
// `stop` from another terminal. No process is found or ended by PID.
import { spawn } from 'node:child_process';
import console from 'node:console';
import { createServer } from 'node:net';
import process from 'node:process';

const [pipe, script, ...args] = process.argv.slice(2);
const waiting = new Set();
const server = createServer((socket) => {
  socket.on('error', () => waiting.delete(socket));
  socket.once('data', () => {
    waiting.add(socket);
    if (child?.stdin.writable) child.stdin.write('stop\n');
  });
});
let child;
server.once('error', (error) => {
  console.error(`demo keeper could not listen on ${pipe}: ${error.message}`);
  process.exit(1);
});
server.listen(pipe, () => {
  child = spawn(process.execPath, [script, ...args], { stdio: ['pipe', 'inherit', 'inherit'] });
  child.stdin.on('error', () => {});
  child.once('close', async (code) => {
    const status = code ?? 1;
    await Promise.all(
      [...waiting].map((socket) => new Promise((done) => socket.end(`closed ${status}\n`, done))),
    );
    process.exit(status);
  });
});
