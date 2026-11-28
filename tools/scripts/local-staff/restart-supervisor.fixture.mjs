import process from 'node:process';
import { setTimeout, clearTimeout } from 'node:timers';

// Inert test child: IPC readiness only, no ports, application config or filesystem.
const lifetime = setTimeout(() => process.exit(0), 5000);
process.on('disconnect', () => {
  clearTimeout(lifetime);
  process.exit(0);
});
process.send?.({ type: 'ready', marker: 'synthetic-inert-fixture' });
