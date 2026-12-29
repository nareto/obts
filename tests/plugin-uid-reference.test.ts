import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { createObsidianVaultHarness, waitUntil, type VaultHarness } from './helpers/obsidianVaultHarness.js';

// obts#80: "Copy obts reference" turns what is open into one link, and the
// obsidian://obts handler turns that link back into the same file, line range or
// canvas selection. Both run against the built plugin artifact and a real vault.

const UID = '01JF8Z3T9K4Q7X2V6MB1NC5RTA';
const CANVAS_UID = '01JF8Z3T9K4Q7X2V6MB1NC5RTB';

const roots: string[] = [];
const harnesses: VaultHarness[] = [];

afterEach(async () => {
  for (const harness of harnesses.splice(0)) await harness.dispose();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })));
});

const NOTE = '---\ntitle: Call notes\n---\nline one\nline two\nline three\nline four\n';

async function fixture(options: { leafViewFor?: (path: string) => any } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'obts-plugin-uid-reference-'));
  roots.push(root);
  await mkdir(join(root, 'Notes'), { recursive: true });
  await mkdir(join(root, 'Boards'), { recursive: true });
  await mkdir(join(root, 'assets'), { recursive: true });
  await writeFile(join(root, 'assets', 'diagram.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  await writeFile(join(root, 'Notes', 'Plan.md'), NOTE);
  await writeFile(join(root, 'Notes', 'Addressed.md'), `---\nuid: ${UID}\n---\nbody\n`);
  await writeFile(join(root, 'Boards', 'Board.canvas'), JSON.stringify({
    nodes: [{ id: 'a1', type: 'text', text: 'A', x: 0, y: 0, width: 200, height: 60 }],
    edges: [],
    metadata: { version: '1.0-1.0', frontmatter: { uid: CANVAS_UID } }
  }));
  // The plugin is not paired here: these commands never talk to a server.
  const harness = await createObsidianVaultHarness({ root, serverUrl: 'http://127.0.0.1:1', vaultName: 'Reference vault', ...options });
  harnesses.push(harness);
  await harness.layoutReady();
  return { root, harness, plugin: harness.plugin as any };
}

/**
 * A canvas as a probed Obsidian holds it: `nodes` is a Map of node objects and
 * the selection holds those same objects, so `select`/`selectOnly` take a node
 * and never an id.
 */
const canvasWith = (nodes: any[]) => {
  const selection = new Set<any>();
  const canvas: any = {
    nodes: new Map(nodes.map((node) => [node.id, node])),
    selection,
    deselectAll() {
      selection.clear();
    },
    select(node: any) {
      selection.add(node);
    },
    selectOnly(node: any) {
      selection.clear();
      selection.add(node);
    }
  };
  return { canvas, selectedIds: () => [...selection].map((node) => node.id) };
};

const lineEditor = (value: string, selection: { from: { line: number; ch: number }; to: { line: number; ch: number } } | null) => {
  const calls: Array<{ from: any; to: any }> = [];
  const editor: any = {
    getValue: () => value,
    getSelection: () => (selection ? 'selected text' : ''),
    getCursor: (which: string) => (which === 'from' ? selection!.from : selection!.to),
    lineCount: () => value.split('\n').length,
    getLine: (line: number) => value.split('\n')[line] ?? '',
    setSelection: (from: any, to: any) => { calls.push({ from, to }); },
    scrollIntoView: () => undefined
  };
  return { editor, calls };
};

describe('copy obts reference', () => {
  it('assigns a uid to a note that has none and copies the uid link', async () => {
    const { root, harness } = await fixture();
    harness.setActiveFile({ path: 'Notes/Plan.md' });
    await harness.runCommand('obts-copy-reference');
    expect(harness.clips).toHaveLength(1);
    const link = harness.clips[0]!;
    expect(link).toMatch(/^obsidian:\/\/obts\?uid=[0-9A-HJKMNP-TV-Z]{26}$/u);
    expect(harness.notices).toContain('obts: added a uid to Notes/Plan.md.');
    const content = await readFile(join(root, 'Notes', 'Plan.md'), 'utf8');
    expect(content).toContain(`uid: ${link.split('uid=')[1]}`);
    expect(content.endsWith('line four\n')).toBe(true);
  });

  it('copies a path reference instead of writing a uid behind an unsaved buffer', async () => {
    const { root, harness } = await fixture();
    const unsaved = `${NOTE}unsaved line\n`;
    harness.setActiveFile({ path: 'Notes/Plan.md' });
    harness.setMarkdownLeaves([{ view: { file: { path: 'Notes/Plan.md' }, editor: { getValue: () => unsaved } } }]);
    await harness.runCommand('obts-copy-reference');
    expect(harness.clips).toEqual(['obsidian://obts?path=Notes%2FPlan.md']);
    // Nothing was written: the editor's next save would have dropped the uid,
    // and the copied link with it.
    expect(await readFile(join(root, 'Notes', 'Plan.md'), 'utf8')).toBe(NOTE);
    expect(harness.notices.some((notice) => notice.includes('has unsaved changes'))).toBe(true);
  });

  it('assigns the uid when the open editor holds exactly what the disk holds', async () => {
    const { root, harness } = await fixture();
    harness.setActiveFile({ path: 'Notes/Plan.md' });
    harness.setMarkdownLeaves([{ view: { file: { path: 'Notes/Plan.md' }, editor: { getValue: () => NOTE } } }]);
    await harness.runCommand('obts-copy-reference');
    expect(harness.clips[0]).toMatch(/^obsidian:\/\/obts\?uid=[0-9A-HJKMNP-TV-Z]{26}$/u);
    expect(await readFile(join(root, 'Notes', 'Plan.md'), 'utf8')).toContain('uid: ');
  });

  it('assigns a uid to a canvas without adding a created date', async () => {
    const { root, harness } = await fixture();
    const path = 'Boards/Undated.canvas';
    await writeFile(join(root, path), JSON.stringify({ nodes: [], edges: [] }));
    await harness.refreshFiles();
    harness.setActiveFile(harness.fileFor(path));
    await harness.runCommand('obts-copy-reference');
    expect(harness.clips[0]).toMatch(/^obsidian:\/\/obts\?uid=[0-9A-HJKMNP-TV-Z]{26}$/u);
    const saved = JSON.parse(await readFile(join(root, path), 'utf8'));
    expect(saved.metadata.frontmatter.uid).toBe(harness.clips[0]!.split('uid=')[1]);
    expect(saved.metadata.frontmatter.created).toBeUndefined();
  });

  it('copies the character range a partial line selection covers', async () => {
    const { harness } = await fixture();
    const { editor } = lineEditor(NOTE, { from: { line: 3, ch: 0 }, to: { line: 5, ch: 4 } });
    const [item] = harness.fireMenu('editor-menu', editor, { file: { path: 'Notes/Addressed.md' } });
    expect(item.title).toBe('Copy obts reference');
    item.click();
    await waitUntil(() => harness.clips.length === 1);
    // The selection stops inside the third selected line, so the link names the
    // characters rather than the whole line.
    expect(harness.clips[0]).toBe(`obsidian://obts?uid=${UID}&lines=4:1-6:4`);
  });

  it('copies whole lines when the selection covers them', async () => {
    const { harness } = await fixture();
    const { editor } = lineEditor(NOTE, { from: { line: 3, ch: 0 }, to: { line: 6, ch: 0 } });
    const [item] = harness.fireMenu('editor-menu', editor, { file: { path: 'Notes/Addressed.md' } });
    item.click();
    await waitUntil(() => harness.clips.length === 1);
    expect(harness.clips[0]).toBe(`obsidian://obts?uid=${UID}&lines=4-6`);
  });

  it('adds the selected canvas nodes from the internal canvas selection', async () => {
    const { harness } = await fixture();
    // The selection holds the node objects themselves, not their ids.
    const view = {
      getViewType: () => 'canvas',
      file: { path: 'Boards/Board.canvas' },
      canvas: { selection: new Set([{ id: 'a1' }, { id: 'b2' }]), nodes: new Map(), edges: new Map() }
    };
    harness.setActiveLeaf({ view });
    await harness.runCommand('obts-copy-reference');
    expect(harness.clips[0]).toBe(`obsidian://obts?uid=${CANVAS_UID}&nodes=a1,b2`);
  });

  it('copies the range selected inside the canvas text node being edited', async () => {
    const { harness } = await fixture();
    const text = 'First line\nsecond line here';
    const nodeEditor = {
      lineCount: () => text.split('\n').length,
      getLine: (line: number) => text.split('\n')[line] ?? '',
      getSelection: () => 'line',
      getCursor: (which: string) => (which === 'from' ? { line: 1, ch: 7 } : { line: 1, ch: 11 })
    };
    const view = {
      getViewType: () => 'canvas',
      file: { path: 'Boards/Board.canvas' },
      canvas: {
        selection: new Set<any>(),
        nodes: new Map([['a1', {
          id: 'a1',
          type: 'text',
          text,
          isEditing: true,
          child: { editMode: { editor: nodeEditor } }
        }]]),
        edges: new Map()
      }
    };
    harness.setActiveLeaf({ view });
    await harness.runCommand('obts-copy-reference');
    expect(harness.clips[0]).toBe(`obsidian://obts?uid=${CANVAS_UID}&lines=2:8-2:11&nodes=a1`);
  });

  it('names the canvas only when the internal selection shape is not recognised', async () => {
    const { harness } = await fixture();
    harness.setActiveLeaf({ view: { getViewType: () => 'canvas', file: { path: 'Boards/Board.canvas' }, canvas: { selection: ['a1'] } } });
    await harness.runCommand('obts-copy-reference');
    expect(harness.clips[0]).toBe(`obsidian://obts?uid=${CANVAS_UID}`);
    expect(harness.notices.some((notice) => notice.includes('could not read the canvas selection'))).toBe(true);
  });

  it('references the file from the file menu, without a selection', async () => {
    const { harness } = await fixture();
    const [item] = harness.fireMenu('file-menu', { path: 'Notes/Addressed.md' });
    item.click();
    await waitUntil(() => harness.clips.length === 1);
    expect(harness.clips[0]).toBe(`obsidian://obts?uid=${UID}`);
  });
});

describe('obsidian://obts handler', () => {
  it('opens the note a uid names when Obsidian includes the action parameter', async () => {
    const { harness } = await fixture();
    await harness.protocolHandlers.get('obts')!({ action: 'obts', uid: UID });
    expect(harness.openedFiles).toEqual(['Notes/Addressed.md']);
  });

  it('opens the canvas a uid names when Obsidian includes the action parameter', async () => {
    const { canvas, selectedIds } = canvasWith([{ id: 'a1' }]);
    const { harness } = await fixture({
      leafViewFor: (path) => ({ getViewType: () => 'canvas', file: { path }, canvas })
    });
    await harness.protocolHandlers.get('obts')!({ action: 'obts', uid: CANVAS_UID, nodes: 'a1' });
    expect(harness.openedFiles).toEqual(['Boards/Board.canvas']);
    expect(selectedIds()).toEqual(['a1']);
  });

  it('opens the note a uid names and selects its lines', async () => {
    const calls: Array<{ from: any; to: any }> = [];
    const editor: any = {
      lineCount: () => 6,
      getLine: () => 'line four',
      setSelection: (from: any, to: any) => calls.push({ from, to }),
      scrollIntoView: () => undefined
    };
    const { harness } = await fixture({
      leafViewFor: (path) => ({ getViewType: () => 'markdown', file: { path }, editor, focus: () => undefined })
    });
    const handler = harness.protocolHandlers.get('obts')!;
    await handler({ uid: UID, lines: '4-6' });
    expect(harness.openedFiles).toEqual(['Notes/Addressed.md']);
    // 1-based inclusive lines become a 0-based editor selection.
    expect(calls).toEqual([{ from: { line: 3, ch: 0 }, to: { line: 5, ch: 'line four'.length } }]);
  });

  it('clamps a line range that runs past the end of the note', async () => {
    const calls: Array<{ from: any; to: any }> = [];
    const editor: any = { lineCount: () => 3, getLine: () => 'body', setSelection: (from: any, to: any) => calls.push({ from, to }) };
    const { harness } = await fixture({ leafViewFor: (path) => ({ getViewType: () => 'markdown', file: { path }, editor }) });
    await harness.protocolHandlers.get('obts')!({ uid: UID, lines: '2-99' });
    expect(calls).toEqual([{ from: { line: 1, ch: 0 }, to: { line: 2, ch: 4 } }]);
  });

  it('opens the note a uid names and selects its character range', async () => {
    const calls: Array<{ from: any; to: any }> = [];
    const value = 'line one\nline two\nline three';
    const editor: any = {
      lineCount: () => 3,
      getLine: (line: number) => value.split('\n')[line] ?? '',
      setSelection: (from: any, to: any) => calls.push({ from, to }),
      scrollIntoView: () => undefined
    };
    const { harness } = await fixture({
      leafViewFor: (path) => ({ getViewType: () => 'markdown', file: { path }, editor, focus: () => undefined })
    });
    await harness.protocolHandlers.get('obts')!({ uid: UID, lines: '2:6-2:8' });
    expect(harness.openedFiles).toEqual(['Notes/Addressed.md']);
    // Columns 6 to 8 of line 2 are "two", at UTF-16 offsets 5 to 8.
    expect(calls).toEqual([{ from: { line: 1, ch: 5 }, to: { line: 1, ch: 8 } }]);
  });

  it('opens the canvas a uid names and selects text inside one node', async () => {
    const calls: Array<{ from: any; to: any }> = [];
    const text = 'First line\nsecond line here';
    const nodeEditor: any = {
      lineCount: () => text.split('\n').length,
      getLine: (line: number) => text.split('\n')[line] ?? '',
      setSelection: (from: any, to: any) => calls.push({ from, to }),
      scrollIntoView: () => undefined,
      focus: () => undefined
    };
    // A probed Obsidian: `startEditing()` sets `isEditing` and puts the editor at
    // `child.editMode.editor`.
    const node: any = {
      id: 'a1',
      type: 'text',
      text,
      isEditing: false,
      startEditing() {
        this.isEditing = true;
        this.child = { editMode: { editor: nodeEditor } };
      }
    };
    const { canvas, selectedIds } = canvasWith([node]);
    const { harness } = await fixture({
      leafViewFor: (path) => ({ getViewType: () => 'canvas', file: { path }, canvas })
    });
    await harness.protocolHandlers.get('obts')!({ uid: CANVAS_UID, nodes: 'a1', lines: '2:8-2:11' });
    expect(harness.openedFiles).toEqual(['Boards/Board.canvas']);
    expect(selectedIds()).toEqual(['a1']);
    expect(calls).toEqual([{ from: { line: 1, ch: 7 }, to: { line: 1, ch: 11 } }]);
  });

  it('selects the node alone when its text cannot be selected', async () => {
    const { canvas, selectedIds } = canvasWith([{ id: 'a1', type: 'text', text: 'A', isEditing: false }]);
    const { harness } = await fixture({
      leafViewFor: (path) => ({ getViewType: () => 'canvas', file: { path }, canvas })
    });
    await harness.protocolHandlers.get('obts')!({ uid: CANVAS_UID, nodes: 'a1', lines: '1:1-1:1' });
    expect(selectedIds()).toEqual(['a1']);
    expect(harness.notices.some((notice) => notice.includes('does not let obts select text inside a canvas node'))).toBe(true);
  });

  it('selects a node that is not a text node when a text range names it', async () => {
    const { canvas, selectedIds } = canvasWith([{ id: 'a1', type: 'file', file: 'Attachments/diagram.png' }]);
    const { harness } = await fixture({
      leafViewFor: (path) => ({ getViewType: () => 'canvas', file: { path }, canvas })
    });
    await harness.protocolHandlers.get('obts')!({ uid: CANVAS_UID, nodes: 'a1', lines: '1' });
    expect(selectedIds()).toEqual(['a1']);
    expect(harness.notices.some((notice) => notice.includes('is not a text node'))).toBe(true);
  });

  it('trusts the metadata cache for notes without a uid and reads only uncached notes', async () => {
    const { harness } = await fixture();
    const reads: string[] = [];
    const originalRead = harness.app.vault.read;
    harness.app.vault.read = async (file: any) => {
      reads.push(file.path);
      return await originalRead.call(harness.app.vault, file);
    };
    await harness.protocolHandlers.get('obts')!({ action: 'obts', uid: UID });
    expect(harness.openedFiles).toEqual(['Notes/Addressed.md']);
    expect(reads.filter((path) => path.endsWith('.md'))).toEqual([]);
  });

  it('reads a note that has no metadata cache entry yet', async () => {
    const { harness } = await fixture();
    const originalGetFileCache = harness.app.metadataCache.getFileCache;
    harness.app.metadataCache.getFileCache = (file: any) => (
      file.path === 'Notes/Addressed.md' ? null : originalGetFileCache(file)
    );
    await harness.protocolHandlers.get('obts')!({ action: 'obts', uid: UID });
    expect(harness.openedFiles).toEqual(['Notes/Addressed.md']);
  });

  it('still reports a uid that several files share and opens the first', async () => {
    const { root, harness } = await fixture();
    await writeFile(join(root, 'Notes', 'Copy.md'), `---\nuid: ${UID}\n---\nbody\n`);
    await harness.refreshFiles();
    await harness.protocolHandlers.get('obts')!({ action: 'obts', uid: UID });
    expect(harness.openedFiles).toEqual(['Notes/Addressed.md']);
    expect(harness.notices).toContain('obts: 2 files share that uid. Opening Notes/Addressed.md.');
  });

  it('opens the canvas a uid names and selects its nodes', async () => {
    const { canvas, selectedIds } = canvasWith([{ id: 'a1' }, { id: 'b2' }]);
    const { harness } = await fixture({
      leafViewFor: (path) => ({ getViewType: () => 'canvas', file: { path }, canvas })
    });
    await harness.protocolHandlers.get('obts')!({ uid: CANVAS_UID, nodes: 'a1,b2' });
    expect(harness.openedFiles).toEqual(['Boards/Board.canvas']);
    // Several nodes go through deselectAll and one select per node object.
    expect(selectedIds()).toEqual(['a1', 'b2']);
  });

  it('reports the nodes a reference names that the canvas no longer has', async () => {
    const { canvas, selectedIds } = canvasWith([{ id: 'a1' }]);
    const { harness } = await fixture({ leafViewFor: (path) => ({ getViewType: () => 'canvas', file: { path }, canvas }) });
    await harness.protocolHandlers.get('obts')!({ uid: CANVAS_UID, nodes: 'a1,gone' });
    expect(selectedIds()).toEqual(['a1']);
    expect(harness.notices).toContain('obts: 1 of 2 selected nodes are not on this canvas.');
  });

  it('reports a canvas without its own selection methods instead of writing into the set', async () => {
    // A canvas whose selection API is missing must not be handed ids: the
    // internal selection holds node objects, so writing strings into it would
    // leave the canvas with a selection it cannot render.
    const selection = new Set<any>();
    const canvas = { nodes: new Map([['a1', { id: 'a1' }]]), selection };
    const { harness } = await fixture({
      leafViewFor: (path) => ({ getViewType: () => 'canvas', file: { path }, canvas })
    });
    await harness.protocolHandlers.get('obts')!({ uid: CANVAS_UID, nodes: 'a1' });
    expect([...selection]).toEqual([]);
    expect(harness.notices).toContain('obts: this Obsidian version does not let obts select canvas nodes.');
  });

  it('opens a path reference for a file that has no uid yet', async () => {
    const { harness } = await fixture();
    await harness.protocolHandlers.get('obts')!({ path: 'Notes/Plan.md' });
    expect(harness.openedFiles).toEqual(['Notes/Plan.md']);
  });

  it('resolves a path literally instead of through Obsidian link resolution', async () => {
    const { harness } = await fixture();
    // A link-style path names no file at the vault root, and the handler does
    // not guess a match in a subfolder the way Obsidian's link resolution would.
    await harness.protocolHandlers.get('obts')!({ path: 'Plan' });
    expect(harness.openedFiles).toEqual([]);
    expect(harness.notices.at(-1)).toBe('obts: no note or canvas is at Plan in this vault.');
  });

  it('refuses a path reference to a file that is not a note or a canvas', async () => {
    const { harness } = await fixture();
    await harness.protocolHandlers.get('obts')!({ path: 'assets/diagram.png' });
    expect(harness.openedFiles).toEqual([]);
    expect(harness.notices.at(-1)).toBe('obts: no note or canvas is at assets/diagram.png in this vault.');
  });

  it('refuses a uid that this vault does not have', async () => {
    const { harness } = await fixture();
    await harness.protocolHandlers.get('obts')!({ uid: '01JF8Z3T9K4Q7X2V6MB1NC5RTZ' });
    expect(harness.openedFiles).toEqual([]);
    expect(harness.notices.at(-1)).toBe('obts: no note or canvas in this vault has the uid 01JF8Z3T9K4Q7X2V6MB1NC5RTZ.');
  });

  it('refuses a reference that belongs to another vault', async () => {
    const { harness } = await fixture();
    await harness.protocolHandlers.get('obts')!({ uid: UID, vault: 'Someone else' });
    expect(harness.openedFiles).toEqual([]);
    expect(harness.notices.at(-1)).toBe('obts: that reference belongs to the vault "Someone else", not "Reference vault".');
  });

  it('refuses a link the grammar does not allow', async () => {
    const { harness } = await fixture();
    await harness.protocolHandlers.get('obts')!({ uid: UID, path: 'Notes/Addressed.md' });
    expect(harness.openedFiles).toEqual([]);
    expect(harness.notices.at(-1)).toContain('not both');

    // Lines address one node's text; several nodes have no one text.
    await harness.protocolHandlers.get('obts')!({ uid: CANVAS_UID, nodes: 'a1,b2', lines: '1' });
    expect(harness.openedFiles).toEqual([]);
    expect(harness.notices.at(-1)).toContain('not both');
  });
});
