import { retainedCatchupHarness } from '../../dist/tests/helpers/retainedCatchupHarness.js';
const requestedMode = process.argv[3] || 'ack-retired';
const mode = ['after-provenance', 'after-capture', 'before-remove', 'after-remove'].includes(requestedMode) ? requestedMode : 'ack-retired';
// The parent kills this child only when it stops reporting progress, so the child carries no deadline
// of its own: it reports every plugin operation label the harness passes and every seam it reaches.
let progressSeq = 0;
function progress(label) {
  if (!process.connected) return;
  progressSeq += 1;
  process.send({ progress: `${label} (#${progressSeq})` });
}
progress(`preparing fixture for ${mode}`);
const { core } = await retainedCatchupHarness(process.argv[2], mode === 'ack-retired', requestedMode === 'extra', progress);
progress('fixture ready');
async function pause(boundary) {
  progress(`stopping at ${boundary}`);
  setInterval(() => {}, 1000);
  process.send({ boundary });
  await new Promise(() => {});
}
if (mode === 'ack-retired') {
  const settle = core.settleAppliedQueue.bind(core);
  core.settleAppliedQueue = async () => { await settle(); await pause(mode); };
  try { await core.pullAndApply(true); }
  catch (error) { progress(`failed ${error.code || error.message}`); process.send({ failed: error.code || error.message }); process.exitCode = 1; process.disconnect(); }
} else {
  if (mode === 'after-provenance') {
    const mutate = core.mutateStaleProvenance.bind(core);
    core.mutateStaleProvenance = async (...args) => { const result = await mutate(...args); await pause(mode); return result; };
  } else if (mode === 'after-capture') {
    const preserve = core.preserveCatchupEdits.bind(core);
    core.preserveCatchupEdits = async (...args) => { const result = await preserve(...args); await pause(mode); return result; };
  } else if (mode === 'before-remove' || mode === 'after-remove') {
    const rm = core.fsp.rm.bind(core.fsp);
    core.fsp.rm = async (filePath, ...args) => {
      if (filePath === core.catchupPath) {
        if (mode === 'before-remove') await pause(mode);
        const result = await rm(filePath, ...args);
        if (mode === 'after-remove') await pause(mode);
        return result;
      }
      return rm(filePath, ...args);
    };
  } else throw new Error(`Unknown catch-up boundary ${mode}`);
  try { await core.syncOnce(); }
  catch (error) { if (!process.connected) throw error; progress(`failed ${error.code || error.message}`); process.send({ failed: error.code || error.message }); process.disconnect(); }
}
