import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { createObsidianVaultHarness, waitUntil, type VaultHarness } from './helpers/obsidianVaultHarness.js';

// "Edit tags…" in a canvas's file menu edits `metadata.frontmatter.tags` from
// inside Obsidian, which gives a canvas no editor for that value. The tests run
// against the built plugin artifact and a real vault.

const require = createRequire(import.meta.url);
const { serializeCanvas } = require('../obsidian-plugin/src/uid.cjs') as { serializeCanvas: (document: unknown) => string };

const UID = '01JF8Z3T9K4Q7X2V6MB1NC5RTA';
const CANVAS_PATH = 'Boards/Project map.canvas';

const roots: string[] = [];
const harnesses: VaultHarness[] = [];

afterEach(async () => {
  for (const harness of harnesses.splice(0)) await harness.dispose();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })));
});

const canvasDocument = (tags: unknown): Record<string, unknown> => ({
  nodes: [
    { id: 'a1', type: 'text', text: '# Plan\n- one', x: 0, y: 0, width: 200, height: 60 },
    { id: 'b2', type: 'file', file: 'Areas/Project/brief.md', x: 300, y: 0, width: 400, height: 300 }
  ],
  edges: [{ id: 'e1', fromNode: 'a1', fromSide: 'right', toNode: 'b2', toSide: 'left' }],
  metadata: {
    version: '1.0-1.0',
    frontmatter: {
      created: '2026-12-01T09:12:00+00:00',
      created_by: 'owner-example',
      tags,
      uid: UID
    }
  },
  x_unknown: { kept: true }
});

const CANVAS = serializeCanvas(canvasDocument(['map', 'ai-created']));

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'obts-plugin-canvas-tags-'));
  roots.push(root);
  await mkdir(join(root, 'Boards'), { recursive: true });
  await mkdir(join(root, 'Notes'), { recursive: true });
  await writeFile(join(root, CANVAS_PATH), CANVAS);
  await writeFile(join(root, 'Notes/Inbox.md'), '---\ntitle: Inbox\n---\nbody\n');
  // The plugin is not paired here: this command never talks to a server.
  const harness = await createObsidianVaultHarness({ root, serverUrl: 'http://127.0.0.1:1', vaultName: 'Canvas tags vault' });
  harnesses.push(harness);
  await harness.layoutReady();
  return { root, harness, plugin: harness.plugin as any };
}

function menuItem(harness: VaultHarness, file: any, title: string): any {
  return harness.fireMenu('file-menu', file).find((item: any) => item.title === title);
}

async function openTagsModal(harness: VaultHarness, path = CANVAS_PATH): Promise<any> {
  const item = menuItem(harness, harness.fileFor(path), 'Edit tags…');
  expect(item).toBeDefined();
  item.click();
  await waitUntil(() => harness.modals.length > 0);
  return harness.modals.at(-1);
}

function textControl(modal: any): any {
  return modal.contentEl.controls.find((control: any) => typeof control.change === 'function');
}

function buttonOf(element: any, label: string): any {
  return element.buttons.find((button: any) => button.text === label);
}

describe('edit canvas tags', () => {
  it('adds "Edit tags…" to the file menu of canvases only', async () => {
    const { harness } = await fixture();
    expect(harness.fireMenu('file-menu', harness.fileFor(CANVAS_PATH)).map((item: any) => item.title)).toEqual([
      'Copy obts reference',
      'Edit tags…'
    ]);
    // Markdown notes already have Obsidian's Properties UI, and a folder is not a canvas.
    expect(harness.fireMenu('file-menu', harness.fileFor('Notes/Inbox.md')).map((item: any) => item.title)).toEqual([
      'Copy obts reference'
    ]);
    expect(harness.fireMenu('file-menu', { path: 'Boards.canvas', children: [] }).map((item: any) => item.title)).toEqual([
      'Copy obts reference'
    ]);
  });

  it('lists the current tags, removes and adds tags, and saves only that list', async () => {
    const { root, harness } = await fixture();
    const modal = await openTagsModal(harness);
    expect(modal.tags).toEqual(['map', 'ai-created']);
    expect(modal.listEl.buttons).toHaveLength(2);

    // Add free text: the leading # is dropped, spaces and commas separate tags,
    // / nesting survives, and a duplicate of an existing tag is ignored.
    textControl(modal).change(' #space/work, Inbox  map ');
    await buttonOf(modal.contentEl, 'Add').click();
    expect(modal.tags).toEqual(['map', 'ai-created', 'space/work', 'Inbox']);

    // Remove the second tag through its own Remove button.
    await modal.listEl.buttons[1].click();
    expect(modal.tags).toEqual(['map', 'space/work', 'Inbox']);

    await buttonOf(modal.contentEl, 'Save').click();
    await waitUntil(() => harness.notices.some((notice) => notice.includes('saved tags')));
    expect(await readFile(join(root, CANVAS_PATH), 'utf8')).toBe(serializeCanvas(canvasDocument(['map', 'space/work', 'Inbox'])));
    expect(harness.notices.at(-1)).toContain(`obts: saved tags on ${CANVAS_PATH}.`);
  });

  it('adds tags typed but not yet added when Save is clicked', async () => {
    const { root, harness } = await fixture();
    const modal = await openTagsModal(harness);
    textControl(modal).change('space/work');
    await buttonOf(modal.contentEl, 'Save').click();
    await waitUntil(() => harness.notices.some((notice) => notice.includes('saved tags')));
    const saved = JSON.parse(await readFile(join(root, CANVAS_PATH), 'utf8'));
    expect(saved.metadata.frontmatter.tags).toEqual(['map', 'ai-created', 'space/work']);
  });

  it('reads string-valued tags and writes them back as an array in order', async () => {
    const { root, harness } = await fixture();
    const path = 'Boards/Shared notes.canvas';
    await writeFile(join(root, path), serializeCanvas(canvasDocument('space/old, #inbox')));
    const modal = await openTagsModal(harness, path);
    expect(modal.tags).toEqual(['space/old', 'inbox']);
    modal.removeTag('inbox');
    await buttonOf(modal.contentEl, 'Save').click();
    await waitUntil(() => harness.notices.some((notice) => notice.includes('saved tags')));
    const saved = JSON.parse(await readFile(join(root, path), 'utf8'));
    expect(saved.metadata.frontmatter.tags).toEqual(['space/old']);
    expect(saved.metadata.frontmatter.uid).toBe(UID);
  });

  it('creates metadata and frontmatter on a canvas that has none', async () => {
    const { root, harness } = await fixture();
    const path = 'Boards/Bare.canvas';
    const bare = serializeCanvas({ nodes: [{ id: 'a1', type: 'text', text: 'A', x: 0, y: 0, width: 200, height: 60 }], edges: [] });
    await writeFile(join(root, path), bare);
    const modal = await openTagsModal(harness, path);
    expect(modal.tags).toEqual([]);
    textControl(modal).change('#space/work');
    await buttonOf(modal.contentEl, 'Save').click();
    await waitUntil(() => harness.notices.some((notice) => notice.includes('saved tags')));
    expect(await readFile(join(root, path), 'utf8')).toBe(serializeCanvas({
      nodes: [{ id: 'a1', type: 'text', text: 'A', x: 0, y: 0, width: 200, height: 60 }],
      edges: [],
      metadata: { frontmatter: { tags: ['space/work'] } }
    }));
  });

  it('reports invalid canvas JSON with a notice and changes nothing', async () => {
    const { root, harness } = await fixture();
    const path = 'Boards/Broken.canvas';
    const broken = '{"nodes":[';
    await writeFile(join(root, path), broken);
    const item = menuItem(harness, harness.fileFor(path), 'Edit tags…');
    item.click();
    await waitUntil(() => harness.notices.length > 0);
    expect(harness.modals).toEqual([]);
    expect(harness.notices.at(-1)).toContain('is not valid canvas JSON');
    expect(await readFile(join(root, path), 'utf8')).toBe(broken);
  });

  it('writes nothing when the canvas became invalid JSON before saving', async () => {
    const { root, harness } = await fixture();
    const modal = await openTagsModal(harness);
    const broken = '{"nodes":[';
    await writeFile(join(root, CANVAS_PATH), broken);
    await buttonOf(modal.contentEl, 'Save').click();
    await waitUntil(() => harness.notices.some((notice) => notice.includes('could not save tags')));
    expect(harness.notices.at(-1)).toContain('not valid JSON');
    expect(await readFile(join(root, CANVAS_PATH), 'utf8')).toBe(broken);
  });

  it('saves through vault.process, the uid write path, while a canvas view is open', async () => {
    const { root, harness } = await fixture();
    // The canvas is open in a tab, as Obsidian's canvas view keeps its own copy.
    harness.leaves.push({
      view: { getViewType: () => 'canvas', file: harness.fileFor(CANVAS_PATH), canvas: { nodes: new Map(), edges: new Map() } }
    });
    let processCalls = 0;
    const vault = harness.app.vault;
    const process = vault.process.bind(vault);
    vault.process = async (file: any, transform: (data: string) => string) => {
      processCalls += 1;
      return await process(file, transform);
    };
    const modal = await openTagsModal(harness);
    modal.removeTag('map');
    await buttonOf(modal.contentEl, 'Save').click();
    await waitUntil(() => harness.notices.some((notice) => notice.includes('saved tags')));
    // One atomic read-modify-write through Obsidian's own vault path; the file on
    // disk is what that path wrote, not a blind overwrite behind the open view.
    expect(processCalls).toBe(1);
    const saved = JSON.parse(await readFile(join(root, CANVAS_PATH), 'utf8'));
    expect(saved.metadata.frontmatter.tags).toEqual(['ai-created']);
  });
});
