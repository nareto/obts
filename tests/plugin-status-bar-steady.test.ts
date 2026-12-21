import { webcrypto } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

import { describe, expect, it } from 'vitest';

import { MemoryDataAdapter } from './helpers/memoryDataAdapter.js';

type Json = Record<string, any>;

const QUIET_MS = 6_000;
const LONG_OPERATION_MS = 30_000;

class StatusItem {
  text = '';
  attrs: Json = {};
  classes = new Set<string>();
  history: string[] = [];
  classList = {
    add: (value: string) => { this.classes.add(value); },
    remove: (value: string) => { this.classes.delete(value); }
  };
  setText(value: string) {
    if (value !== this.text) {
      this.text = value;
      this.history.push(value);
    }
  }
  setAttribute(name: string, value: string) { this.attrs[name] = value; }
  addEventListener() {}
}

function createClock() {
  let now = 1_700_000_000_000;
  let nextTimerId = 1;
  const timers = new Map<number, { fn: () => void; at: number }>();
  const schedule = (fn: () => void, milliseconds = 0) => {
    const id = nextTimerId++;
    timers.set(id, { fn, at: now + Math.max(0, Number(milliseconds) || 0) });
    return id;
  };
  const cancel = (id: number) => { timers.delete(id); };
  const advance = (milliseconds: number) => {
    const target = now + milliseconds;
    for (let guard = 0; guard < 100_000; guard += 1) {
      let nextId: number | null = null;
      let nextAt = Infinity;
      for (const [id, timer] of timers) {
        if (timer.at <= target && (timer.at < nextAt || timer.at === nextAt && nextId !== null && id < nextId)) {
          nextId = id;
          nextAt = timer.at;
        }
      }
      if (nextId === null) break;
      const timer = timers.get(nextId)!;
      timers.delete(nextId);
      now = timer.at;
      timer.fn();
    }
    now = target;
  };
  return { now: () => now, schedule, cancel, advance };
}

async function createHarness() {
  const clock = createClock();
  const adapter = new MemoryDataAdapter();
  const statusItems: StatusItem[] = [];
  const notices: string[] = [];
  const documentStub = {
    hidden: false,
    addEventListener: () => undefined,
    removeEventListener: () => undefined
  };
  const windowStub: Json = {
    open: () => undefined,
    setTimeout: clock.schedule,
    clearTimeout: clock.cancel,
    setInterval: () => 1,
    clearInterval: () => undefined,
    addEventListener: () => undefined,
    removeEventListener: () => undefined
  };
  class Plugin {
    app!: Json;
    manifest = { id: 'obts' };
    async loadData() { return {}; }
    async saveData() {}
    addStatusBarItem() {
      const item = new StatusItem();
      statusItems.push(item);
      return item;
    }
    addRibbonIcon() { return null; }
    addSettingTab() {}
    addCommand() {}
    registerEvent() {}
    registerObsidianProtocolHandler() {}
    registerInterval() {}
    registerDomEvent() {}
  }
  const obsidian = {
    Plugin,
    PluginSettingTab: class { constructor(_app: Json, _plugin: Json) {} },
    Setting: class {},
    Notice: class { constructor(message: string) { notices.push(message); } },
    Modal: class {},
    Platform: { isMobile: false, isDesktopApp: true },
    apiVersion: '1.9.12',
    requestUrl: async () => ({ status: 503, headers: {}, json: {}, text: '{}', arrayBuffer: new ArrayBuffer(0) })
  };
  const module = { exports: {} as any };
  class ClockDate extends Date {
    static now() { return clock.now(); }
  }
  const context = vm.createContext({
    module,
    exports: module.exports,
    require: (name: string) => {
      if (name !== 'obsidian') throw new Error(`Unexpected runtime require: ${name}`);
      return obsidian;
    },
    window: windowStub,
    document: documentStub,
    navigator: { onLine: true },
    crypto: webcrypto,
    console,
    TextEncoder,
    TextDecoder,
    Blob,
    Response,
    Request,
    Headers,
    URL,
    ArrayBuffer,
    Uint8Array,
    AbortController,
    Date: ClockDate,
    setTimeout: clock.schedule,
    clearTimeout: clock.cancel,
    setInterval: () => 1,
    clearInterval: () => undefined
  });
  Object.assign(context, { globalThis: context });
  new vm.Script(await readFile('obsidian-plugin/main.js', 'utf8'), { filename: 'obsidian-plugin/main.js' }).runInContext(context);
  const plugin: Json = new module.exports();
  plugin.app = {
    vault: {
      adapter,
      getName: () => 'Status bar test vault',
      on: () => ({ unsubscribe: () => undefined })
    },
    workspace: {
      on: () => ({ unsubscribe: () => undefined }),
      onLayoutReady: () => undefined,
      getLeavesOfType: () => []
    },
    setting: { open: () => undefined, openTabById: () => undefined }
  };
  await plugin.onload();
  plugin.clientReady = true;
  plugin.client = {
    noteSyncTimingPhase: () => undefined,
    reportDeviceStatus: async () => undefined,
    beginSyncTimingAttempt: () => true,
    endSyncTimingAttempt: () => true,
    staleProvenanceSettleAt: async () => null
  };
  const statusItem = statusItems[0]!;
  // Settle the startup Checking label so a test starts from a quiet device.
  plugin.setStatus('Synced');
  clock.advance(QUIET_MS);
  statusItem.history.length = 0;
  return { plugin, statusItem, clock, notices };
}

describe('steady status bar', () => {
  it('shows one steady Syncing text through 15 routine sync cycles and settles to Synced after quiet', async () => {
    const { plugin, statusItem, clock } = await createHarness();
    const routineStages: Array<{ label: string; point?: string }> = [
      { label: 'Checking' },
      { label: 'Checking (local files) 1/20', point: 'file_inventory_check' },
      { label: 'Preparing upload', point: 'upload_prepare' },
      { label: 'Uploading' },
      { label: 'Uploading 1/3 (packing chunk 1/4)' },
      { label: 'Uploading 2/3' },
      { label: 'Merging on server', point: 'upload_finalize' },
      { label: 'Merging', point: 'upload_finalize' },
      { label: 'Finishing update (finishing)', point: 'upload_finalize' },
      { label: 'Checking (requesting changes)', point: 'sync_request' },
      { label: 'Applying (acknowledging)', point: 'apply_finalize' },
      { label: 'Applying (finishing)', point: 'apply_finalize' },
      { label: 'Downloaded 2 sync chunks', point: 'sync_download' }
    ];
    let tooltipShowedStage = false;
    for (let cycle = 0; cycle < 15; cycle += 1) {
      // Typing in between attempts: a watcher hint queues an attempt.
      plugin.syncQueued = true;
      plugin.setStatus('Checking');
      clock.advance(1500);
      expect(plugin.beginSync('Background sync', 'watcher')).toBe(true);
      plugin.syncQueued = false;
      for (const stage of routineStages) {
        if (stage.point) plugin.setOperationProgress(stage.label, stage.point);
        else plugin.setStatus(stage.label);
        expect(statusItem.text).toBe('obts: Syncing');
        if (stage.label === 'Merging on server') tooltipShowedStage = String(statusItem.attrs.title || '').includes('Merging on server');
        clock.advance(120);
      }
      plugin.setPersistedStatus({ status_label: 'Synced', last_error_code: null });
      plugin.endSync(true);
      // A pause of a few seconds between typed bursts must not flip the text.
      if (cycle < 14) {
        clock.advance(2500 + (cycle % 3) * 700);
        expect(statusItem.text).toBe('obts: Syncing');
      }
    }
    expect(tooltipShowedStage).toBe(true);
    // No change during continuous typing after the first routine transition.
    expect(statusItem.history).toEqual(['obts: Syncing']);
    expect(new Set(statusItem.history)).toEqual(new Set(['obts: Syncing']));
    clock.advance(3000);
    expect(statusItem.text).toBe('obts: Syncing');
    clock.advance(QUIET_MS - 3000 - 1);
    expect(statusItem.text).toBe('obts: Syncing');
    clock.advance(1);
    expect(statusItem.text).toBe('obts: Synced');
    expect(statusItem.history).toEqual(['obts: Syncing', 'obts: Synced']);
    expect(new Set(statusItem.history)).toEqual(new Set(['obts: Syncing', 'obts: Synced']));
  });

  const attentionCases: Array<{ label: string; expected: string }> = [
    { label: 'Conflict resolution needed', expected: 'Conflict resolution needed' },
    { label: 'Review needed', expected: 'Out of sync' },
    { label: 'Out of sync (last error 2h ago)', expected: 'Out of sync (last error 2h ago)' },
    { label: 'Out of sync — local recovery required', expected: 'Out of sync — local recovery required' },
    { label: 'Out of sync — file exceeds upload limit', expected: 'Out of sync — file exceeds upload limit' },
    { label: 'Recovery required', expected: 'Recovery required' },
    { label: 'Blocked', expected: 'Blocked' },
    { label: 'Server repair required', expected: 'Server repair required' },
    { label: 'Restart required', expected: 'Restart required' },
    { label: 'Server retrying', expected: 'Server retrying' },
    { label: 'Offline', expected: 'Offline' },
    { label: 'Paused', expected: 'Paused' },
    { label: 'Checking (server unavailable; retrying)', expected: 'Checking (server unavailable; retrying)' }
  ];

  for (const testCase of attentionCases) {
    it(`shows ${testCase.expected} immediately and never replaces it with Syncing until it ends`, async () => {
      const { plugin, statusItem, clock } = await createHarness();
      plugin.syncQueued = true;
      plugin.setStatus('Checking');
      clock.advance(1500);
      expect(plugin.beginSync('Background sync', 'watcher')).toBe(true);
      plugin.syncQueued = false;
      plugin.setOperationProgress('Preparing upload', 'upload_prepare');
      expect(statusItem.text).toBe('obts: Syncing');

      plugin.setStatus(testCase.label);
      expect(statusItem.text).toBe(`obts: ${testCase.expected}`);

      // Both a running attempt and a later one keep the attention text while it lasts.
      plugin.setOperationProgress('Uploading 1/3', 'upload_prepare');
      expect(statusItem.text).toBe(`obts: ${testCase.expected}`);
      plugin.endSync(true);
      expect(statusItem.text).toBe(`obts: ${testCase.expected}`);
      expect(plugin.beginSync('Background sync', 'watcher')).toBe(true);
      plugin.setOperationProgress('Applying (finishing)', 'apply_finalize');
      expect(statusItem.text).toBe(`obts: ${testCase.expected}`);
      plugin.endSync(true);
      expect(statusItem.text).toBe(`obts: ${testCase.expected}`);

      // Only a fresh authoritative state ends the attention label.
      plugin.setPersistedStatus({ status_label: 'Synced', last_error_code: null });
      expect(statusItem.text).toBe('obts: Synced');
    });
  }

  const detailedOperations = [
    'Rebuilding from server',
    'Completing sync setup',
    'Replacing local vault',
    'Recovering upload checkpoint'
  ];
  for (const initialLabel of detailedOperations) {
    it(`shows the stage at once for the user-started ${initialLabel} operation`, async () => {
      const { plugin, statusItem } = await createHarness();
      expect(plugin.beginSync(initialLabel, 'user')).toBe(true);
      plugin.setOperationProgress('Checking (local files) 2/10', 'file_inventory_check');
      expect(statusItem.text).toBe('obts: Checking (local files) 2/10');
      plugin.setOperationProgress('Uploading 1/4', 'upload_prepare');
      expect(statusItem.text).toBe('obts: Uploading 1/4');
      plugin.endSync(true);
    });
  }

  it('shows the stage again after a single operation crosses the long-operation threshold', async () => {
    const { plugin, statusItem, clock } = await createHarness();
    expect(plugin.beginSync('Sync now', 'user')).toBe(true);
    plugin.setOperationProgress('Uploading 2/4', 'upload_prepare');
    expect(statusItem.text).toBe('obts: Syncing');
    expect(statusItem.attrs.title).toContain('Uploading 2/4');

    clock.advance(LONG_OPERATION_MS - 1);
    expect(statusItem.text).toBe('obts: Syncing');
    clock.advance(1);
    expect(statusItem.text).toContain('Uploading 2/4');
    expect(statusItem.text).toContain('taking longer than expected');

    plugin.setOperationProgress('Uploading 3/4', 'upload_prepare');
    expect(statusItem.text).toContain('Uploading 3/4');

    plugin.setPersistedStatus({ status_label: 'Synced', last_error_code: null });
    plugin.endSync(true);
    expect(statusItem.text).toBe('obts: Syncing');
    clock.advance(QUIET_MS);
    expect(statusItem.text).toBe('obts: Synced');
  });

  it('keeps the detailed label in the tooltip and settings status row while the bar shows Syncing', async () => {
    const { plugin, statusItem } = await createHarness();
    expect(plugin.beginSync('Sync now', 'user')).toBe(true);
    plugin.setOperationProgress('Uploading 7/12', 'upload_prepare');
    expect(statusItem.text).toBe('obts: Syncing');
    expect(statusItem.attrs.title).toContain('Uploading 7/12');
    expect(plugin.currentStatusLabel).toBe('Uploading 7/12');
    expect(plugin.settingsStatusLabel({ status_label: 'Checking' })).toBe('Uploading 7/12');
    plugin.endSync(true);
  });
});
