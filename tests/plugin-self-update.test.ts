import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { PLUGIN_VERSION } from '../obsidian-plugin/src/version.js';
import { ObtsPluginClient } from '../src/client/core.js';
import { mobileHarness, UiElement, waitUntil } from './helpers/mobileOnboardingHarness.js';

const SERVER = 'https://obts.example.com';
const DIRECTORY = '.obsidian/plugins/obts';
const DATA = '{"serverUrl":"https://obts.example.com","deviceName":"Desk"}';
const [major, minor] = PLUGIN_VERSION.split('.').map(Number) as [number, number];
const NEWER = `${major}.${minor + 1}.0`;
const HOUR = 60 * 60 * 1000;
const UPDATED = `obts: Plugin updated to ${NEWER}.`;
const RESTART = 'obts: Restart Obsidian to finish the plugin update.';
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function release(version: string, id = 'obts'): Record<string, string> {
  const files: Record<string, string> = {
    'manifest.json': JSON.stringify({ id, version }),
    'main.js': `// plugin ${version}`,
    'styles.css': `/* styles ${version} */`
  };
  files.SHA256SUMS = Object.entries(files)
    .map(([name, body]) => `${createHash('sha256').update(body).digest('hex')}  ${name}\n`).join('');
  return files;
}

async function fixture(served: Record<string, string> = release(NEWER)) {
  const root = await mkdtemp(join(tmpdir(), 'obts-self-update-'));
  const requests: string[] = [];
  const hooks = { requested: (_url: string): void => undefined };
  const client = await mobileHarness(root, SERVER, {
    request: async (request) => {
      requests.push(request.url);
      hooks.requested(request.url);
      const body = served[new URL(request.url).pathname.replace('/plugin/', '')];
      const bytes = new TextEncoder().encode(body ?? '');
      return { status: body === undefined ? 404 : 200, headers: {}, arrayBuffer: bytes.buffer, text: body ?? '' };
    }
  });
  cleanups.push(async () => { client.dispose(); await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });
  await waitUntil(() => client.plugin.operationAvailability() === 'available');

  await mkdir(join(root, DIRECTORY), { recursive: true });
  for (const [name, body] of Object.entries({ ...release('0.0.1'), 'data.json': DATA })) {
    if (name !== 'SHA256SUMS') await writeFile(join(root, DIRECTORY, name), body);
  }
  // Only the plugin's folder: a client that starts beside an update writes its own state.
  const writes: string[] = [];
  const adapter = client.plugin.app.vault.adapter;
  const writeBinary = adapter.writeBinary.bind(adapter);
  adapter.writeBinary = async (path: string, bytes: ArrayBuffer) => {
    if (path.startsWith('.obsidian/plugins/')) writes.push(path);
    await writeBinary(path, bytes);
  };
  const reload: string[] = [];
  client.plugin.app.plugins = {
    loadManifests: async () => { reload.push('loadManifests'); },
    disablePlugin: async (id: string) => { reload.push(`disable ${id} (${client.plugin.operationAvailability()})`); },
    enablePlugin: async (id: string) => { reload.push(`enable ${id}`); }
  };
  const read = async (name: string) => await readFile(join(root, DIRECTORY, name), 'utf8');
  return { ...client, root, served, writes, reload, read, hooks, urls: requests };
}

/** Starts the plugin's automatic checks on fake timers; `pass` runs the clock and settles the checks and reloads it started. */
async function automatic(client: Awaited<ReturnType<typeof fixture>>) {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  const runs = vi.spyOn(client.plugin, 'runAutomaticUpdate');
  const reloads = vi.spyOn(client.plugin, 'reloadInstalledPlugin');
  client.plugin.startAfterLayoutReady();
  return {
    runs,
    async pass(milliseconds: number) {
      await vi.advanceTimersByTimeAsync(milliseconds);
      await Promise.all([...runs.mock.results, ...reloads.mock.results].map((result) => result.value));
    }
  };
}

describe('automatic plugin update', () => {
  it('installs a newer version 30 seconds after the layout is ready, without user action', async () => {
    const client = await fixture();
    const clock = await automatic(client);
    await clock.pass(29_999);
    expect(client.urls).toEqual([]);
    await clock.pass(1);
    expect(client.writes).toEqual([`${DIRECTORY}/main.js`, `${DIRECTORY}/styles.css`, `${DIRECTORY}/manifest.json`]);
    expect(await client.read('main.js')).toBe(client.served['main.js']);
    expect(client.reload).toEqual(['loadManifests', 'disable obts (available)', 'enable obts']);
    expect(client.notices).toEqual([UPDATED]);
  });

  it('checks once an hour with the manifest alone, taking no lease when there is nothing newer', async () => {
    const client = await fixture(release(PLUGIN_VERSION));
    const lease = vi.spyOn(client.plugin, 'beginSync');
    const status = vi.spyOn(client.plugin, 'setStatus');
    const clock = await automatic(client);
    await clock.pass(30_000);
    expect(client.urls).toEqual([`${SERVER}/plugin/manifest.json`]);
    await clock.pass(HOUR - 1);
    expect(client.urls).toHaveLength(1);
    await clock.pass(1);
    expect(client.urls).toEqual([`${SERVER}/plugin/manifest.json`, `${SERVER}/plugin/manifest.json`]);
    expect(lease).not.toHaveBeenCalled();
    expect(status).not.toHaveBeenCalled();
    expect(client.notices).toEqual([]);
    await expectUntouched(client);
  });

  it('installs on a device that is not paired and whose client is not ready', async () => {
    const client = await fixture();
    const clock = await automatic(client);
    client.plugin.clientReady = false;
    const initialize = vi.spyOn(client.core, 'initialize').mockRejectedValue(new Error('cannot start'));
    await clock.pass(30_000);
    expect(initialize).not.toHaveBeenCalled();
    expect(client.notices).toEqual([UPDATED]);
  });

  type Fixture = Awaited<ReturnType<typeof fixture>>;
  const modal = { querySelector: (selector: string) => selector === '.modal-container' ? {} : null };
  it.each<[string, (client: Fixture) => Promise<() => void>]>([
    ['a sync runs', async (client) => {
      expect(client.plugin.beginSync('Sync now', 'user')).toBe(true);
      return () => client.plugin.endSync(true);
    }],
    ['the startup does not finish', async (client) => {
      client.plugin.clientReady = false;
      expect(client.plugin.beginSync('Initializing obts', 'startup')).toBe(true);
      return () => client.plugin.endSync(true);
    }],
    ['a setup is pending', async (client) => {
      const pending = vi.spyOn(client.core, 'readPendingOnboarding').mockResolvedValue({ journal: { stage: 'approved' } });
      return () => { pending.mockResolvedValue(null); };
    }],
    ['the settings tab is visible', async (client) => {
      client.plugin.settingTab.containerEl = new UiElement();
      await client.plugin.settingTab.display();
      return () => client.plugin.settingTab.hide();
    }],
    ['a modal is open', async (client) => {
      (client.context as any).document.querySelector = modal.querySelector;
      return () => { (client.context as any).document.querySelector = () => null; };
    }],
    ['a modal is open in the active window', async (client) => {
      (client.context as any).activeDocument = { ...modal };
      return () => { (client.context as any).activeDocument.querySelector = () => null; };
    }]
  ])('installs at once while %s and reloads within a minute after it ends', async (_case, block) => {
    const client = await fixture();
    const unblock = await block(client);
    const clock = await automatic(client);
    await clock.pass(30_000);
    // A restart of Obsidian from here on runs the new version, even when what blocks the reload never ends.
    for (const name of ['main.js', 'styles.css', 'manifest.json']) expect(await client.read(name)).toBe(client.served[name]);
    await clock.pass(60_000);
    expect(client.writes).toHaveLength(3);
    expect(client.reload).toEqual([]);
    expect(client.notices).toEqual([]);
    unblock();
    await clock.pass(60_000);
    expect(client.writes).toHaveLength(3);
    expect(client.reload).toEqual(['loadManifests', 'disable obts (available)', 'enable obts']);
    expect(client.notices).toEqual([UPDATED]);
  });

  it('reloads into the installed version when the server is gone', async () => {
    const client = await fixture();
    expect(client.plugin.beginSync('Sync now', 'user')).toBe(true);
    const clock = await automatic(client);
    await clock.pass(30_000);
    for (const name of Object.keys(client.served)) delete client.served[name];
    client.urls.length = 0;
    client.plugin.endSync(true);
    await clock.pass(60_000);
    expect(client.urls).toEqual([]);
    expect(client.notices).toEqual([UPDATED]);
  });

  it('installs a version that the server offers while the reload into an earlier one waits', async () => {
    const client = await fixture();
    expect(client.plugin.beginSync('Initializing obts', 'startup')).toBe(true);
    const clock = await automatic(client);
    await clock.pass(30_000);
    const next = `${major}.${minor + 2}.0`;
    Object.assign(client.served, release(next));
    await clock.pass(HOUR);
    expect(await client.read('main.js')).toBe(client.served['main.js']);
    client.plugin.endSync(true);
    await clock.pass(60_000);
    expect(client.notices).toEqual([`obts: Plugin updated to ${next}.`]);
  });

  it('does not reload when a modal opens while it downloads', async () => {
    const client = await fixture();
    client.hooks.requested = (url) => {
      if (url.endsWith('/main.js')) (client.context as any).activeDocument = modal;
    };
    const clock = await automatic(client);
    await clock.pass(30_000);
    expect(client.writes).toHaveLength(3);
    expect(client.reload).toEqual([]);
    client.hooks.requested = () => undefined;
    (client.context as any).activeDocument = undefined;
    await clock.pass(60_000);
    expect(client.notices).toEqual([UPDATED]);
  });

  it('treats an unreadable setup as none pending', async () => {
    const client = await fixture();
    vi.spyOn(client.core, 'readPendingOnboarding').mockRejectedValue(new Error('unreadable journal'));
    const clock = await automatic(client);
    await clock.pass(30_000);
    expect(client.notices).toEqual([UPDATED]);
  });

  it.each(['manifest.json', 'main.js'])('shows nothing when %s cannot be downloaded and succeeds at a later check', async (name) => {
    const client = await fixture();
    const body = client.served[name]!;
    delete client.served[name];
    const clock = await automatic(client);
    await clock.pass(30_000);
    await clock.pass(HOUR - 1);
    expect(client.notices).toEqual([]);
    await expectUntouched(client);
    client.served[name] = body;
    await clock.pass(1);
    expect(client.notices).toEqual([UPDATED]);
  });

  it('does not install a version again when Obsidian could not reload it, also after a reload of the plugin', async () => {
    const client = await fixture();
    delete client.plugin.app.plugins.enablePlugin;
    const clock = await automatic(client);
    await clock.pass(30_000);
    await clock.pass(HOUR);
    expect(client.writes).toHaveLength(3);
    expect(client.notices).toEqual([RESTART]);

    // A reload that did not take: a new instance of the old version in the same Obsidian session.
    client.plugin.onunload();
    const second = new (client.context as any).module.exports();
    second.app = client.plugin.app;
    await second.onload();
    const runs = vi.spyOn(second, 'runAutomaticUpdate');
    second.startAfterLayoutReady();
    client.urls.length = 0;
    await vi.advanceTimersByTimeAsync(30_000);
    await Promise.all(runs.mock.results.map((result) => result.value));
    expect(client.urls.filter((url) => url.includes('/plugin/'))).toEqual([`${SERVER}/plugin/manifest.json`]);
    expect(client.writes).toHaveLength(3);
    second.onunload();
  });

  it('does not reinstall what the button installed when the reload was unavailable', async () => {
    const client = await fixture();
    delete client.plugin.app.plugins.enablePlugin;
    await client.plugin.updatePlugin();
    const clock = await automatic(client);
    await clock.pass(30_000);
    expect(client.writes).toHaveLength(3);
    expect(client.notices).toEqual([RESTART]);
  });

  it('waits for open settings again after a reload the user asked for has failed', async () => {
    const client = await fixture();
    const enablePlugin = client.plugin.app.plugins.enablePlugin;
    delete client.plugin.app.plugins.enablePlugin;
    await client.plugin.updatePlugin();
    client.plugin.app.plugins.enablePlugin = enablePlugin;
    client.plugin.settingTab.containerEl = new UiElement();
    await client.plugin.settingTab.display();
    Object.assign(client.served, release(`${major}.${minor + 2}.0`));
    const clock = await automatic(client);
    await clock.pass(30_000);
    expect(client.writes).toHaveLength(6);
    expect(client.notices).toEqual([RESTART]);
  });

  it('checks 5 seconds after the server reports a newer version, once per version', async () => {
    const client = await fixture(release(PLUGIN_VERSION));
    const clock = await automatic(client);
    await clock.pass(30_000);
    client.urls.length = 0;
    const compatibility = { update_available: true, update_required: false, recommended_version: NEWER };
    client.plugin.handlePluginCompatibility(compatibility);
    await clock.pass(4_999);
    expect(client.urls).toEqual([]);
    await clock.pass(1);
    expect(client.urls).toEqual([`${SERVER}/plugin/manifest.json`]);
    client.plugin.handlePluginCompatibility(compatibility);
    await clock.pass(5_000);
    expect(client.urls).toHaveLength(1);

    Object.assign(client.served, release(NEWER));
    client.plugin.handlePluginCompatibility({ ...compatibility, update_required: true });
    await clock.pass(5_000);
    expect(client.notices).toContain(UPDATED);
  });

  it('starts no check before the layout is ready', async () => {
    const client = await fixture();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    client.plugin.handlePluginCompatibility({ update_available: true, update_required: false, recommended_version: NEWER });
    await vi.advanceTimersByTimeAsync(2 * HOUR);
    expect(client.urls).toEqual([]);
  });

  it('stops when the plugin is unloaded, also during a download', async () => {
    const client = await fixture();
    client.hooks.requested = (url) => {
      if (url.endsWith('/main.js')) client.plugin.onunload();
    };
    const clock = await automatic(client);
    await clock.pass(30_000);
    expect(client.writes).toEqual([]);
    expect(client.reload).toEqual([]);
    client.urls.length = 0;
    client.plugin.handlePluginCompatibility({ update_available: true, update_required: false, recommended_version: NEWER });
    await clock.pass(2 * HOUR);
    expect(client.urls).toEqual([]);
  });

  it('cancels the pending check on unload', async () => {
    const client = await fixture();
    const clock = await automatic(client);
    client.plugin.onunload();
    await clock.pass(2 * HOUR);
    expect(clock.runs).not.toHaveBeenCalled();
    expect(client.urls).toEqual([]);
  });

  it('is never started by the headless client', async () => {
    const root = await mkdtemp(join(tmpdir(), 'obts-self-update-headless-'));
    // Before the client exists, so that no timer of its construction escapes the fake clock.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    const headless = new ObtsPluginClient(root, { serverUrl: SERVER, deviceName: 'Headless' });
    cleanups.push(async () => {
      headless.stopDeviceStatusReports();
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });
    const requests = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('offline'));
    await headless.initialize();
    (headless.client as any).plugin.handlePluginCompatibility({ update_available: true, update_required: false, recommended_version: NEWER });
    await vi.advanceTimersByTimeAsync(2 * HOUR);
    expect(requests).not.toHaveBeenCalled();
  });
});

async function expectUntouched(client: Awaited<ReturnType<typeof fixture>>) {
  expect(client.writes).toEqual([]);
  expect(client.reload).toEqual([]);
  expect(await client.read('main.js')).toBe('// plugin 0.0.1');
  expect(client.plugin.operationAvailability()).toBe('available');
}

describe('plugin update from the server', () => {
  it('writes a newer version with the manifest last, keeps data.json and reloads the plugin', async () => {
    const client = await fixture();
    await client.plugin.updatePlugin();
    expect(client.urls[0]).toBe(`${SERVER}/plugin/manifest.json`);
    expect(client.writes).toEqual([`${DIRECTORY}/main.js`, `${DIRECTORY}/styles.css`, `${DIRECTORY}/manifest.json`]);
    for (const name of ['main.js', 'styles.css', 'manifest.json']) expect(await client.read(name)).toBe(client.served[name]);
    expect(await client.read('data.json')).toBe(DATA);
    expect(client.reload).toEqual(['loadManifests', 'disable obts (available)', 'enable obts']);
    expect(client.notices).toEqual([`obts: Plugin updated to ${NEWER}.`]);
  });

  it('writes into the directory Obsidian reports for the plugin', async () => {
    const client = await fixture();
    client.plugin.manifest.dir = '.obsidian/plugins/obts-checkout';
    await mkdir(join(client.root, '.obsidian/plugins/obts-checkout'));
    await client.plugin.updatePlugin();
    expect(client.writes.at(-1)).toBe('.obsidian/plugins/obts-checkout/manifest.json');
  });

  it.each(['main.js', 'styles.css', 'manifest.json'])('writes nothing when %s does not match its checksum', async (name) => {
    const client = await fixture();
    client.served[name] += ' ';
    await client.plugin.updatePlugin();
    await expectUntouched(client);
    expect(client.notices).toHaveLength(1);
    expect(client.notices[0]).toContain('checksums');
  });

  it.each([PLUGIN_VERSION, '0.0.2', `${PLUGIN_VERSION}-beta.1`])('writes nothing when the server offers %s', async (version) => {
    const client = await fixture(release(version));
    await client.plugin.updatePlugin();
    await expectUntouched(client);
    expect(client.urls).toEqual([`${SERVER}/plugin/manifest.json`]);
    expect(client.notices).toEqual([`obts: The plugin is up to date (${PLUGIN_VERSION}).`]);
  });

  it.each([release(NEWER, 'other'), release('latest')])('refuses a manifest of another plugin or without a version', async (served) => {
    const client = await fixture(served);
    await client.plugin.updatePlugin();
    await expectUntouched(client);
    expect(client.notices).toHaveLength(1);
    expect(client.notices[0]).toContain('manifest');
  });

  it('refuses plain HTTP to another host before any request and accepts it on loopback', async () => {
    const client = await fixture();
    client.plugin.settings.serverUrl = 'http://obts.example.com';
    await client.plugin.updatePlugin();
    expect(client.urls).toEqual([]);
    await expectUntouched(client);
    expect(client.notices).toHaveLength(1);
    expect(client.notices[0]).toContain('HTTPS');

    for (const loopback of ['http://localhost:3000', 'http://127.0.0.1:3000', 'http://[::1]:3000/']) {
      client.plugin.settings.serverUrl = loopback;
      client.urls.length = 0;
      await client.plugin.updatePlugin();
      expect(client.urls[0]).toBe(`${loopback.replace(/\/$/u, '')}/plugin/manifest.json`);
    }
  });

  it('works when the client is not ready', async () => {
    const client = await fixture();
    client.plugin.clientReady = false;
    const initialize = vi.spyOn(client.core, 'initialize').mockRejectedValue(new Error('cannot start'));
    await client.plugin.updatePlugin();
    expect(initialize).not.toHaveBeenCalled();
    expect(await client.read('main.js')).toBe(client.served['main.js']);
  });

  it('installs while an operation runs, says what starts it, and reloads when the operation ends', async () => {
    const client = await fixture();
    const clock = await automatic(client);
    expect(client.plugin.beginSync('Initializing obts', 'startup')).toBe(true);
    await client.plugin.updatePlugin();
    expect(await client.read('manifest.json')).toBe(client.served['manifest.json']);
    expect(client.reload).toEqual([]);
    expect(client.notices).toEqual([
      `obts: Version ${NEWER} is installed. It starts when the running operation ends, or when you restart Obsidian.`
    ]);
    client.plugin.endSync(true);
    await clock.pass(60_000);
    expect(client.writes).toHaveLength(3);
    expect(client.notices.slice(1)).toEqual([UPDATED]);
  });

  it('reloads after an operation although the settings with the button are still open', async () => {
    const client = await fixture();
    const clock = await automatic(client);
    client.plugin.settingTab.containerEl = new UiElement();
    await client.plugin.settingTab.display();
    expect(client.plugin.beginSync('Sync now', 'user')).toBe(true);
    await client.plugin.updatePlugin();
    client.plugin.endSync(true);
    await clock.pass(60_000);
    expect(client.notices.slice(1)).toEqual([UPDATED]);
  });

  it('joins an install that already runs and reloads once', async () => {
    const client = await fixture();
    await Promise.all([client.plugin.updatePlugin(), client.plugin.runAutomaticUpdate(), client.plugin.updatePlugin()]);
    expect(client.writes).toHaveLength(3);
    expect(client.reload).toEqual(['loadManifests', 'disable obts (available)', 'enable obts']);
    expect(client.notices).toEqual([UPDATED]);
  });

  it('does not reload while another install writes the files', async () => {
    const client = await fixture();
    const clock = await automatic(client);
    expect(client.plugin.beginSync('Sync now', 'user')).toBe(true);
    await client.plugin.updatePlugin();
    let deliver: () => void = () => undefined;
    client.plugin.pluginInstall = new Promise<void>((resolve) => { deliver = resolve; }).finally(() => { client.plugin.pluginInstall = null; });
    client.plugin.endSync(true);
    await clock.pass(60_000);
    expect(client.reload).toEqual([]);
    deliver();
    await clock.pass(60_000);
    expect(client.notices.slice(1)).toEqual([UPDATED]);
  });

  it('keeps waiting when a sync starts just before the reload', async () => {
    const client = await fixture();
    const clock = await automatic(client);
    const plugins = client.plugin.app.plugins;
    const loadManifests = plugins.loadManifests;
    plugins.loadManifests = async () => { expect(client.plugin.beginSync('Sync now', 'user')).toBe(true); };
    await client.plugin.updatePlugin();
    expect(client.reload).toEqual([]);
    expect(client.notices[0]).toContain('is installed');
    plugins.loadManifests = loadManifests;
    client.plugin.endSync(true);
    await clock.pass(60_000);
    expect(client.notices.slice(1)).toEqual([UPDATED]);
  });

  it.each(['download', 'reload'])('leaves a plugin disabled that the user disabled during the %s', async (moment) => {
    const client = await fixture();
    if (moment === 'download') client.hooks.requested = (url) => { if (url.endsWith('/main.js')) client.plugin.onunload(); };
    else client.plugin.app.plugins.loadManifests = async () => { client.plugin.onunload(); };
    await client.plugin.updatePlugin();
    expect(client.reload).toEqual([]);
    expect(client.notices).toEqual([]);
  });

  it('ends a failed download in one notice', async () => {
    const client = await fixture();
    delete client.served['styles.css'];
    await client.plugin.updatePlugin();
    await expectUntouched(client);
    expect(client.notices).toEqual(['obts: Plugin update failed. The server did not provide the plugin (HTTP 404).']);
  });

  it('puts the installed files back when a write fails', async () => {
    const client = await fixture();
    const adapter = client.plugin.app.vault.adapter;
    const writeBinary = adapter.writeBinary.bind(adapter);
    let failed = false;
    adapter.writeBinary = async (path: string, bytes: ArrayBuffer) => {
      if (!failed && path.endsWith('styles.css')) {
        failed = true;
        throw new Error('no space left');
      }
      await writeBinary(path, bytes);
    };
    await client.plugin.updatePlugin();
    expect(await client.read('main.js')).toBe('// plugin 0.0.1');
    expect(await client.read('styles.css')).toBe('/* styles 0.0.1 */');
    expect(client.reload).toEqual([]);
    expect(client.notices).toHaveLength(1);
    expect(client.notices[0]).toContain('no space left');
  });

  it.each([
    ['disablePlugin', (plugins: any) => { delete plugins.disablePlugin; }],
    ['enablePlugin', (plugins: any) => { delete plugins.enablePlugin; }],
    ['a working enablePlugin', (plugins: any) => { plugins.enablePlugin = async () => { throw new Error('private API changed'); }; }]
  ])('asks for a restart without %s', async (_case, damage) => {
    const client = await fixture();
    damage(client.plugin.app.plugins);
    await client.plugin.updatePlugin();
    expect(await client.read('manifest.json')).toBe(client.served['manifest.json']);
    expect(client.notices).toEqual(['obts: Restart Obsidian to finish the plugin update.']);
    // A plugin that cannot be enabled again is not disabled either.
    if (typeof client.plugin.app.plugins.enablePlugin !== 'function') {
      expect(client.reload).toEqual(['loadManifests']);
    }
  });

  it('offers the update as a command, a settings row before pairing and a button on the required-version notice', async () => {
    const client = await fixture();
    expect(client.commands.has('obts-update-plugin')).toBe(true);
    expect(client.commands.has('obts-update-plugin-via-brat')).toBe(false);
    const update = vi.spyOn(client.plugin, 'updatePlugin').mockResolvedValue(undefined);
    await client.commands.get('obts-update-plugin')!();
    expect(update).toHaveBeenCalledTimes(1);

    const obsidian = (client.context as any).require('obsidian');
    const names = vi.spyOn(obsidian.Setting.prototype, 'setName');
    const descriptions = vi.spyOn(obsidian.Setting.prototype, 'setDesc');
    const container = new UiElement();
    client.plugin.settingTab.containerEl = container;
    await client.plugin.settingTab.display();
    expect(names).toHaveBeenCalledWith('Plugin version');
    expect(descriptions).toHaveBeenCalledWith(PLUGIN_VERSION);
    await container.buttons.find((button) => button.text === 'Update').click();
    expect(update).toHaveBeenCalledTimes(2);

    let press: () => void = () => { throw new Error('the notice has no button'); };
    const button = { addEventListener: (_name: string, listener: () => void) => { press = listener; } };
    Object.defineProperty(obsidian.Notice.prototype, 'noticeEl', {
      value: { createEl: (_tag: string, options: { text: string }) => { expect(options.text).toBe('Update'); return button; } }
    });
    // An update that is not required installs itself, so nothing is announced.
    client.plugin.handlePluginCompatibility({ update_available: true, update_required: false, recommended_version: NEWER });
    expect(client.notices).toEqual([]);
    const required = { update_available: true, update_required: true, recommended_version: NEWER };
    client.plugin.handlePluginCompatibility(required);
    client.plugin.handlePluginCompatibility(required);
    expect(client.notices.filter((notice) => notice.includes(NEWER))).toHaveLength(1);
    press();
    expect(update).toHaveBeenCalledTimes(3);
  });
});
