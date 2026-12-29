import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { createObsidianVaultHarness, type VaultHarness } from './helpers/obsidianVaultHarness.js';

// A canvas created in this vault on this device records when it was created in
// `metadata.frontmatter.created` beside the uid the plugin adds. Older edited
// canvases, applied files and the explicit uid commands keep no invented date,
// because on a synced device the file's own timestamps can be the sync time.

const UID_PATTERN = /^[0-9A-HJKMNP-TV-Z]{26}$/u;
const CREATED_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/u;
const EMPTY_CANVAS = JSON.stringify({ nodes: [], edges: [] });

const roots: string[] = [];
const harnesses: VaultHarness[] = [];

afterEach(async () => {
  for (const harness of harnesses.splice(0)) await harness.dispose();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })));
});

function stopQueuedSync(plugin: any): void {
  if (plugin.queuedSyncTimer !== null) {
    clearTimeout(plugin.queuedSyncTimer);
    plugin.queuedSyncTimer = null;
  }
  plugin.syncQueued = false;
}

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'obts-plugin-uid-created-'));
  roots.push(root);
  await mkdir(join(root, 'Boards'), { recursive: true });
  await mkdir(join(root, 'Notes'), { recursive: true });
  // Older files that already exist when the plugin starts, as they do after a
  // restart. They have no uid yet.
  await writeFile(join(root, 'Boards', 'Older.canvas'), EMPTY_CANVAS);
  await writeFile(join(root, 'Notes', 'Older.md'), 'older body\n');
  // The plugin is not paired here: these watcher events never talk to a server.
  const harness = await createObsidianVaultHarness({ root, serverUrl: 'http://127.0.0.1:1', vaultName: 'Created vault' });
  harnesses.push(harness);
  await harness.layoutReady();
  const plugin = harness.plugin as any;
  stopQueuedSync(plugin);
  return { root, harness, plugin };
}

async function writeVaultFile(root: string, harness: VaultHarness, path: string, content: string): Promise<void> {
  await writeFile(join(root, path), content);
  await harness.refreshFiles();
}

async function emitAndFlush(root: string, harness: VaultHarness, plugin: any, event: 'create' | 'modify', path: string, content?: string): Promise<void> {
  if (content !== undefined) await writeVaultFile(root, harness, path, content);
  harness.emitVault(event, harness.fileFor(path));
  stopQueuedSync(plugin);
  await plugin.flushUidAssignments();
  stopQueuedSync(plugin);
}

function countWrites(harness: VaultHarness): () => number {
  let writes = 0;
  const vault = harness.app.vault;
  const process = vault.process.bind(vault);
  vault.process = async (file: any, transform: (data: string) => string) => {
    writes += 1;
    return await process(file, transform);
  };
  return () => writes;
}

async function savedCanvas(root: string, path: string): Promise<any> {
  return JSON.parse(await readFile(join(root, path), 'utf8'));
}

describe('created date on new canvases', () => {
  it('writes uid and created in one write to a new empty canvas', async () => {
    const { root, harness, plugin } = await fixture();
    const path = 'Boards/New.canvas';
    const writes = countWrites(harness);
    await emitAndFlush(root, harness, plugin, 'create', path, '{}');
    const saved = await savedCanvas(root, path);
    expect(UID_PATTERN.test(saved.metadata?.frontmatter?.uid ?? '')).toBe(true);
    expect(saved.metadata.frontmatter.created).toMatch(CREATED_PATTERN);
    expect(Math.abs(Date.parse(saved.metadata.frontmatter.created) - Date.now())).toBeLessThan(5000);
    expect(writes()).toBe(1);
  });

  it('keeps a new canvas that starts as an empty file and dates it on the first save', async () => {
    const { root, harness, plugin } = await fixture();
    const path = 'Boards/Blank canvas.canvas';
    // The uid code refuses an empty canvas file as invalid JSON and leaves it untouched.
    await emitAndFlush(root, harness, plugin, 'create', path, '');
    expect(await readFile(join(root, path), 'utf8')).toBe('');
    // Obsidian's first save writes the empty canvas; the path is still the canvas created here.
    await emitAndFlush(root, harness, plugin, 'modify', path, EMPTY_CANVAS);
    const saved = await savedCanvas(root, path);
    expect(UID_PATTERN.test(saved.metadata?.frontmatter?.uid ?? '')).toBe(true);
    expect(saved.metadata.frontmatter.created).toMatch(CREATED_PATTERN);
  });

  it('keeps the created date a new canvas already carries', async () => {
    const { root, harness, plugin } = await fixture();
    const path = 'Boards/Template.canvas';
    const stated = '2026-12-01T09:12:00+00:00';
    const content = JSON.stringify({ nodes: [], edges: [], metadata: { frontmatter: { created: stated, tags: ['map'] } } });
    const writes = countWrites(harness);
    await emitAndFlush(root, harness, plugin, 'create', path, content);
    const saved = await savedCanvas(root, path);
    expect(saved.metadata.frontmatter.created).toBe(stated);
    expect(UID_PATTERN.test(saved.metadata.frontmatter.uid ?? '')).toBe(true);
    expect(saved.metadata.frontmatter.tags).toEqual(['map']);
    expect(writes()).toBe(1);
  });

  it('gives an edited older canvas a uid without a created date', async () => {
    const { root, harness, plugin } = await fixture();
    const path = 'Boards/Older.canvas';
    const edited = JSON.stringify({ nodes: [{ id: 'a1', type: 'text', text: 'A', x: 0, y: 0, width: 200, height: 60 }], edges: [] });
    await emitAndFlush(root, harness, plugin, 'modify', path, edited);
    const saved = await savedCanvas(root, path);
    expect(UID_PATTERN.test(saved.metadata?.frontmatter?.uid ?? '')).toBe(true);
    expect(saved.metadata.frontmatter.created).toBeUndefined();
  });

  it('does not date an older canvas that Obsidian announces with a startup create event', async () => {
    const { root, harness, plugin } = await fixture();
    const path = 'Boards/Older.canvas';
    await emitAndFlush(root, harness, plugin, 'create', path);
    const saved = await savedCanvas(root, path);
    expect(UID_PATTERN.test(saved.metadata?.frontmatter?.uid ?? '')).toBe(true);
    expect(saved.metadata.frontmatter.created).toBeUndefined();
  });

  it('never touches a canvas the plugin applied from the server', async () => {
    const { root, harness, plugin } = await fixture();
    const path = 'Boards/Applied.canvas';
    const content = JSON.stringify({ nodes: [], edges: [] });
    await writeVaultFile(root, harness, path, content);
    plugin.noteAppliedPaths([path]);
    harness.emitVault('create', harness.fileFor(path));
    stopQueuedSync(plugin);
    await plugin.flushUidAssignments();
    expect(await readFile(join(root, path), 'utf8')).toBe(content);

    const during = 'Boards/During apply.canvas';
    await writeVaultFile(root, harness, during, content);
    plugin.isApplying = true;
    harness.emitVault('create', harness.fileFor(during));
    stopQueuedSync(plugin);
    await plugin.flushUidAssignments();
    plugin.isApplying = false;
    expect(await readFile(join(root, during), 'utf8')).toBe(content);
  });

  it('adds only a uid to a new Markdown note', async () => {
    const { root, harness, plugin } = await fixture();
    const path = 'Notes/New note.md';
    await emitAndFlush(root, harness, plugin, 'create', path, 'brand new note\n');
    const content = await readFile(join(root, path), 'utf8');
    expect(content).toMatch(/^---\nuid: [0-9A-HJKMNP-TV-Z]{26}\n---\nbrand new note\n$/u);
    expect(content).not.toContain('created:');
  });

  it('keeps the created date when a new canvas is renamed before its uid lands', async () => {
    const { root, harness, plugin } = await fixture();
    const oldPath = 'Boards/Untitled.canvas';
    const newPath = 'Boards/Named.canvas';
    await writeVaultFile(root, harness, oldPath, '{}');
    harness.emitVault('create', harness.fileFor(oldPath));
    stopQueuedSync(plugin);
    await rename(join(root, oldPath), join(root, newPath));
    await harness.refreshFiles();
    harness.emitVault('rename', harness.fileFor(newPath), oldPath);
    stopQueuedSync(plugin);
    await plugin.flushUidAssignments();
    stopQueuedSync(plugin);
    const saved = await savedCanvas(root, newPath);
    expect(UID_PATTERN.test(saved.metadata?.frontmatter?.uid ?? '')).toBe(true);
    expect(saved.metadata.frontmatter.created).toMatch(CREATED_PATTERN);
  });
});
