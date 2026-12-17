// Stands in for a test runner such as Jest: starts a worker process, records both process IDs,
// and runs until it is stopped. With "ignore-term", both ignore SIGTERM, so only SIGKILL stops them.
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';

const [pidFile, mode] = process.argv.slice(2);
const ignoreTerm = mode === 'ignore-term';
if (ignoreTerm) {
  process.on('SIGTERM', () => {});
}
const worker = spawn(
  process.execPath,
  ['-e', `${ignoreTerm ? "process.on('SIGTERM', () => {});" : ''} setInterval(() => {}, 1000);`],
  { stdio: 'ignore' },
);
writeFileSync(pidFile, `${process.pid} ${worker.pid}\n`);
setInterval(() => {}, 1000);
