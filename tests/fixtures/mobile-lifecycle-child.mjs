const [mode] = process.argv.slice(2);
const keepAlive = setInterval(() => {}, 1000);
let ticks = 0;

function complete() {
  process.send({ complete: true }, () => {
    clearInterval(keepAlive);
    process.disconnect();
  });
}

process.on('message', (message) => {
  // Progress is driven by the parent, so a case never depends on a real interval outrunning the
  // fixture's stall budget on a loaded host.
  if (message === 'tick') {
    ticks += 1;
    process.send({ progress: `tick ${ticks}` });
    return;
  }
  if (mode === 'clean') process.exit(0);
  if (mode === 'signal') process.kill(process.pid, 'SIGTERM');
  if (mode === 'message-hang') process.send({ complete: true });
  if (mode === 'progress') complete();
  if (mode === 'boundary') process.send({ boundary: 'synthetic' });
  if (mode === 'success') complete();
  // 'progress-then-stall' reports ticks and then goes silent on 'go'.
});
process.stdout.write('ready\n');
