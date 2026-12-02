const [mode] = process.argv.slice(2);
const keepAlive = setInterval(() => {}, 1000);
process.on('message', () => {
  if (mode === 'clean') process.exit(0);
  if (mode === 'signal') process.kill(process.pid, 'SIGTERM');
  if (mode === 'message-hang') process.send({ complete: true });
  if (mode === 'progress' || mode === 'progress-then-stall') {
    // A child whose work is slow reports it; only silence means it is hung.
    const ticks = mode === 'progress' ? 12 : 3;
    let sent = 0;
    const timer = setInterval(() => {
      sent += 1;
      process.send({ progress: `tick ${sent}` });
      if (sent < ticks) return;
      clearInterval(timer);
      if (mode === 'progress-then-stall') return;
      process.send({ complete: true }, () => {
        clearInterval(keepAlive);
        process.disconnect();
      });
    }, 100);
  }
  if (mode === 'boundary') process.send({ boundary: 'synthetic' });
  if (mode === 'success') {
    process.send({ complete: true }, () => {
      clearInterval(keepAlive);
      process.disconnect();
    });
  }
});
process.stdout.write('ready\n');
