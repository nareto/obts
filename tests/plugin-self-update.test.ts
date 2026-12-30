import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { PLUGIN_VERSION } from '../obsidian-plugin/src/version.js';
import { mobileHarness, UiElement, waitUntil } from './helpers/mobileOnboardingHarness.js';

const SERVER = 'https://obts.example.com';
const DIRECTORY = '.obsidian/plugins/obts';
const DATA = '{"serverUrl":"https://obts.example.com","deviceName":"Desk"}';
const [major, minor] = PLUGIN_VERSION.split('.').map(Number) as [number, number];
const NEWER = `${major}.${minor + 1}.0`;
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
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
  const client = await mobileHarness(root, SERVER, {
    request: async (request) => {
      requests.push(request.url);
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
  const writes: string[] = [];
  const adapter = client.plugin.app.vault.adapter;
  const writeBinary = adapter.writeBinary.bind(adapter);
  adapter.writeBinary = async (path: string, bytes: ArrayBuffer) => {
    writes.push(path);
    await writeBinary(path, bytes);
  };
  const reload: string[] = [];
  client.plugin.app.plugins = {
    loadManifests: async () => { reload.push('loadManifests'); },
    disablePlugin: async (id: string) => { reload.push(`disable ${id} (${client.plugin.operationAvailability()})`); },
    enablePlugin: async (id: string) => { reload.push(`enable ${id}`); }
  };
  const read = async (name: string) => await readFile(join(root, DIRECTORY, name), 'utf8');
  return { ...client, root, served, writes, reload, read, urls: requests };
}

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

  it('is refused while a sync holds the operation lease', async () => {
    const client = await fixture();
    expect(client.plugin.beginSync('Sync now', 'user')).toBe(true);
    await client.plugin.updatePlugin();
    expect(client.urls).toEqual([]);
    expect(client.writes).toEqual([]);
    expect(client.notices).toHaveLength(1);
    expect(client.notices[0]).toContain('when the sync is finished');
    client.plugin.endSync(true);
  });

  it('ends a failed download in one notice and releases the lease', async () => {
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

  it('offers the update as a command, a settings row before pairing and a button on the version notice', async () => {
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
    const compatibility = { update_available: true, update_required: false, recommended_version: NEWER };
    client.plugin.handlePluginCompatibility(compatibility);
    client.plugin.handlePluginCompatibility(compatibility);
    expect(client.notices.filter((notice) => notice.includes(NEWER))).toHaveLength(1);
    press();
    expect(update).toHaveBeenCalledTimes(3);
  });
});
