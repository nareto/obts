#!/usr/bin/env node

// Runs the plugin install page (OBTS-SEC-PLUGIN-001) in headless Chromium against the built server
// (`npm run build` first). A directory of the origin private file system stands in for the picked vault.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';

const root = resolve(process.argv[2] ?? fileURLToPath(new URL('..', import.meta.url)));
const require = createRequire(join(root, 'package.json'));
const { chromium } = require('playwright');
const { expect } = require('playwright/test');
const { createObtsServer } = await import(pathToFileURL(join(root, 'dist/src/server/app.js')).href);
const screenshots = join(root, 'tmp/install-page');
await mkdir(screenshots, { recursive: true });
const PLUGIN_FILES = ['main.js', 'manifest.json', 'styles.css'];
const served = Object.fromEntries(await Promise.all(PLUGIN_FILES.map(async (name) =>
  [name, await readFile(join(root, 'dist/obsidian-plugin', name), 'utf8')])));
const data = await mkdtemp(join(tmpdir(), 'obts-install-page-'));
const server = await createObtsServer({ dataDir: join(data, 'data') }, { readiness: { autoStart: false } });
let browser;
let failures = 0;
let count = 0;

/** Every file below the vault, keyed by its path; a directory has the value null. */
const readVault = (page) => page.evaluate(async () => {
  const entries = {};
  const walk = async (directory, prefix) => {
    for await (const [name, handle] of directory.entries()) {
      if (handle.kind === 'file') entries[prefix + name] = await (await handle.getFile()).text();
      else {
        entries[`${prefix}${name}`] = null;
        await walk(handle, `${prefix}${name}/`);
      }
    }
  };
  await walk(await (await navigator.storage.getDirectory()).getDirectoryHandle(window.__vaultName), '');
  return entries;
});

const writeVault = (page, files) => page.evaluate(async (files) => {
  for (const [path, text] of Object.entries(files)) {
    let directory = await (await navigator.storage.getDirectory()).getDirectoryHandle(window.__vaultName, { create: true });
    const parts = path.split('/');
    for (const part of parts.slice(0, -1)) directory = await directory.getDirectoryHandle(part, { create: true });
    const writable = await (await directory.getFileHandle(parts.at(-1), { create: true })).createWritable();
    await writable.write(text);
    await writable.close();
  }
}, files);

const installed = (entries) => {
  for (const name of PLUGIN_FILES) assert.equal(entries[`.obsidian/plugins/obts/${name}`], served[name], name);
};

try {
  const origin = await server.app.listen({ host: '127.0.0.1', port: 0 });
  browser = await chromium.launch({ headless: true, ...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE } : {}) });

  async function scenario(name, run, { picker = true, vault = 'Notes', colorScheme = 'light' } = {}) {
    count += 1;
    const context = await browser.newContext({ viewport: { width: 412, height: 915 }, colorScheme });
    try {
      await context.addInitScript(({ picker, vault }) => {
        window.__vaultName = vault;
        // The order the page creates or replaces files in.
        window.__written = [];
        const getFileHandle = FileSystemDirectoryHandle.prototype.getFileHandle;
        FileSystemDirectoryHandle.prototype.getFileHandle = function (name, options) {
          if (options?.create) window.__written.push(name);
          return getFileHandle.call(this, name, options);
        };
        window.showDirectoryPicker = !picker ? undefined : async (options) => {
          if (options?.mode !== 'readwrite') throw new Error('The picker must ask for write access.');
          if (window.__cancelPicker) throw new DOMException('cancelled', 'AbortError');
          return await (await navigator.storage.getDirectory()).getDirectoryHandle(window.__vaultName, { create: true });
        };
      }, { picker, vault });
      const page = await context.newPage();
      const errors = [];
      page.on('pageerror', (error) => errors.push(error.message));
      page.on('request', (request) => {
        if (!request.url().startsWith(`${origin}/`) && !request.url().startsWith('data:')) errors.push(`external request ${request.url()}`);
      });
      await page.goto(`${origin}/install`);
      await run(page);
      assert.deepEqual(errors, []);
      await page.screenshot({ path: join(screenshots, `${name}.png`), fullPage: true });
      console.log(`ok ${name}`);
    } catch (error) {
      failures += 1;
      console.error(`not ok ${name}\n${error.stack ?? error}`);
    } finally {
      await context.close();
    }
  }

  const button = (page) => page.getByRole('button', { name: 'Choose vault folder and install' });
  const status = (page) => page.getByRole('status');

  await scenario('choose-folder', async (page) => {
    await expect(button(page)).toBeVisible();
    await expect(page.getByText('normal device storage')).toBeVisible();
    await expect(page.locator('#shell')).toBeHidden();
    await page.evaluate(() => { window.__cancelPicker = true; });
    await button(page).click();
    await expect(button(page)).toBeEnabled();
    await expect(status(page)).toHaveText('');
  });

  await scenario('new-vault', async (page) => {
    await button(page).click();
    await expect(status(page)).toContainText('Set up sync');
    assert.deepEqual(await page.evaluate(() => window.__written),
      ['main.js', 'styles.css', 'manifest.json', 'data.json', 'community-plugins.json']);
    const entries = await readVault(page);
    installed(entries);
    assert.deepEqual(JSON.parse(entries['.obsidian/plugins/obts/data.json']), { serverUrl: origin });
    assert.deepEqual(JSON.parse(entries['.obsidian/community-plugins.json']), ['obts']);
  });

  await scenario('existing-vault', async (page) => {
    const settings = '{ "serverUrl": "https://obts.example.com",\n  "deviceName": "Phone" }';
    await writeVault(page, {
      'note.md': 'a note',
      '.obsidian/community-plugins.json': '["dataview", "calendar"]',
      '.obsidian/plugins/obts/data.json': settings,
      '.obsidian/plugins/obts/manifest.json': '{"id":"obts","version":"0.0.1"}'
    });
    await button(page).click();
    await expect(status(page)).toContainText('Restart Obsidian');
    await expect(status(page)).not.toContainText('Set up sync');
    const entries = await readVault(page);
    installed(entries);
    assert.equal(entries['.obsidian/plugins/obts/data.json'], settings);
    assert.equal(entries['note.md'], 'a note');
    assert.deepEqual(JSON.parse(entries['.obsidian/community-plugins.json']), ['dataview', 'calendar', 'obts']);
  });

  await scenario('unreadable-plugin-list', async (page) => {
    await writeVault(page, { '.obsidian/community-plugins.json': '{"not":"a list"}' });
    await button(page).click();
    await expect(status(page)).toContainText('by hand');
    assert.equal((await readVault(page))['.obsidian/community-plugins.json'], '{"not":"a list"}');
  });

  await scenario('folder-with-notes', async (page) => {
    await writeVault(page, { 'note.md': 'a note' });
    page.once('dialog', (dialog) => {
      assert.match(dialog.message(), /"Notes".*part of the vault/u);
      void dialog.dismiss();
    });
    await button(page).click();
    await expect(button(page)).toBeEnabled();
    assert.deepEqual(await readVault(page), { 'note.md': 'a note' });
    page.once('dialog', (dialog) => void dialog.accept());
    await button(page).click();
    await expect(status(page)).toContainText('Set up sync');
    installed(await readVault(page));
  });

  await scenario('obsidian-folder', async (page) => {
    await button(page).click();
    await expect(status(page)).toContainText('folder that contains it');
    assert.deepEqual(await readVault(page), {});
  }, { vault: '.obsidian' });

  await scenario('wrong-checksum', async (page) => {
    await page.route('**/plugin/main.js', async (route) => {
      const response = await route.fetch();
      await route.fulfill({ response, body: `${await response.text()} ` });
    });
    await button(page).click();
    await expect(status(page)).toContainText('checksums');
    await expect(status(page)).toContainText('Try again');
    await expect(button(page)).toBeEnabled();
    assert.deepEqual(await readVault(page), {});
  });

  const shell = async (page) => {
    await expect(page.getByText('On a phone or tablet, open this page in Chrome.')).toBeVisible();
    await expect(page.locator('#command')).toHaveText(`curl -fsSL ${origin}/install.sh | bash -s -- "/path/to/your/vault"`);
    await expect(page.getByText('normal device storage')).toBeVisible();
    await expect(page.locator('#picker')).toBeHidden();
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin });
    await page.getByRole('button', { name: 'Copy command' }).click();
    await expect(status(page)).toContainText('Command copied');
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), await page.locator('#command').textContent());
  };
  await scenario('without-directory-picker', shell, { picker: false });
  await scenario('without-directory-picker-dark', shell, { picker: false, colorScheme: 'dark' });
} finally {
  await browser?.close();
  await server.app.close();
  await rm(data, { recursive: true, force: true });
}

console.log(`${count - failures}/${count} install page scenarios passed; screenshots in ${screenshots}`);
if (failures) process.exitCode = 1;
