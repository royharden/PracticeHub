import process from 'node:process';
import { setTimeout, clearTimeout } from 'node:timers';

// Fabricated, nonfunctional sentinel only. No app imports, descendants or listeners.
const timer = setTimeout(() => process.exit(1), 30000);
const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const value = JSON.parse(chunks.join(''));
if (value.marker !== 'fabricated-staff-sentinel' || value.port !== 23456) process.exit(2);
process.stdout.write('Staff workspace: http://127.0.0.1:23456/  ');
process.stdout.write('(synthetic data, Ctrl+C to stop)\n');
process.on('SIGTERM', () => {
  clearTimeout(timer);
  process.exit(0);
});
