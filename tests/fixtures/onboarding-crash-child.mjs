import { mobileHarness, click } from '../../dist/tests/helpers/mobileOnboardingHarness.js';

const [root, serverUrl, boundary] = process.argv.slice(2);
let armed = true;
const cursors = [];
// The parent fixture kills this child only when it stops reporting progress, so every observable step is
// reported: an HTTP exchange, and a new plugin pairing of operation label and status. The child therefore
// carries no deadline of its own — a fixed one measured the host and killed a resumed setup that was
// polling its server merge every 250 ms (pipeline 35).
let progressSeq = 0;
function progress(label) {
  if (!process.connected) return;
  progressSeq += 1;
  process.send({ progress: `${label} (#${progressSeq})` });
}
function observe(plugin) {
  let label = `${plugin.activeOperationProgressLabel ?? 'idle'} / ${plugin.currentStatusLabel ?? 'idle'}`;
  return setInterval(() => {
    const current = `${plugin.activeOperationProgressLabel ?? 'idle'} / ${plugin.currentStatusLabel ?? 'idle'}`;
    if (current === label) return;
    label = current;
    progress(`status ${current}`);
  }, 250);
}
async function stop(point) {
  if (!armed || point !== boundary) return;
  armed = false;
  progress(`stopping at ${point}`);
  process.send({ boundary: point });
  await new Promise(() => {});
}
const harness = await mobileHarness(root, serverUrl, { request: async (request, send) => {
  const path = new URL(request.url).pathname;
  progress(`${request.method} ${path}`);
  if (request.url.endsWith('/sync/pull-chunk')) cursors.push(JSON.parse(request.body).cursor);
  const response = await send();
  progress(`${request.method} ${path} ${response.status}`);
  if (request.url.includes('/connections/') && request.url.endsWith('/complete')) await stop('accepted');
  if (request.url.endsWith('/sync/applied')) await stop('acknowledged');
  if (request.url.endsWith('/onboarding/complete')) await stop('activated');
  return response;
} });
const core = harness.core;
const rename = core.fsp.rename.bind(core.fsp);
core.fsp.rename = async (source, destination) => {
  await rename(source, destination);
  if (destination.endsWith('/onboarding.json')) {
    const journal = JSON.parse(await core.fsp.readFile(destination, 'utf8'));
    if (journal.stage === 'registering' && journal.analysis) await stop('enrollment');
    if (journal.registered_device_id) await stop('registered');
    if (journal.stage === 'uploading_proposal' && journal.proposal_commit) await stop('proposal');
  }
  if (destination.endsWith('/device-token.json')) await stop('credential');
  if (destination.endsWith('/state.json')) {
    const state = JSON.parse(await core.fsp.readFile(destination, 'utf8'));
    if (state.device_id) await stop('identity');
  }
  if (destination.endsWith('/pull-transfer.json')) {
    const checkpoint = JSON.parse(await core.fsp.readFile(destination, 'utf8'));
    if (checkpoint.complete) await stop('checkpoint');
    else if (checkpoint.next_cursor > 0) await stop('chunk');
  }
  if (/\/recovery\/rec_/.test(destination)) await stop('recovery');
  if (destination.endsWith('/apply-journal.json')) {
    const journal = JSON.parse(await core.fsp.readFile(destination, 'utf8'));
    if (journal.phase === 'committed') await stop('committed');
    if (journal.phase === 'recovery_bundle_written') await stop('apply-recovery');
  }
  if (destination.endsWith('/pending-applied-ack.json')) await stop('pending-ack');
};
const updateRef = core.updateRef.bind(core);
core.updateRef = async (...args) => {
  await updateRef(...args);
  const state = await core.readState();
  if (args[0] === 'refs/heads/local' && state.local_main && args[1] !== state.local_main) await stop('proposal-ref');
};
const displace = core.displaceApplyPath.bind(core);
core.displaceApplyPath = async (...args) => {
  const retainedFile = await displace(...args);
  if (args[1] === 'note.md') await stop('displaced');
  return retainedFile;
};
const write = core.writeTargetFilesFromJournal.bind(core);
core.writeTargetFilesFromJournal = async (...args) => { await write(...args); await stop('files'); };
const statusTimer = observe(harness.plugin);
let result;
try {
  progress('opening modal');
  const modal = await harness.open();
  progress('modal open');
  const label = ['Resume setup', 'Replace local contents', 'Create vault and upload'].find(text => modal.contentEl.buttons.some(button => button.text === text));
  progress(`clicking ${label}`);
  await click(modal, label);
  // Liveness belongs to the parent's stall budget, which this child feeds; a deadline here would only
  // fail on the host being slow while the resumed setup is still making its own requests.
  while (modal.onboardingRunning) await new Promise(resolve => setTimeout(resolve, 25));
  progress('onboarding finished');
  if (!modal.contentEl.allText.includes('Sync is ready')) throw new Error(`Setup did not complete: ${(await core.readPendingOnboarding())?.journal.last_error_code || (await core.readState()).last_error_code || 'unknown'}`);
  result = { complete: true, cursors };
} catch (error) {
  progress(`failed ${error && error.message}`);
  result = { failed: error.code || error.message };
  process.exitCode = 1;
} finally {
  clearInterval(statusTimer);
  progress('disposing harness');
  // The harness drains the device-status send the plugin started before it unloads, so the report
  // above is about the setup, not about a request still holding the vault open.
  await harness.dispose();
}
// This process owns no work after it reports. Exiting when its result is on the wire keeps its lifetime a
// property of this fixture: a plugin request still in flight (a device status report, a keep-alive socket
// the server has not answered yet) otherwise decided when the child died, and the parent read that as a
// hung child after 20 s of real progress.
try {
  process.send(result, () => process.exit(process.exitCode ?? 0));
} catch {
  process.exit(process.exitCode ?? 0);
}
