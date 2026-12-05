import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';

import { describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);

type Reference = {
  uid: string | null;
  path: string | null;
  lines: { start: number; end: number } | null;
  nodes: string[] | null;
  vault: string | null;
};
type UidCandidates = {
  path: string;
  uid?: string;
  created?: string;
  mtime?: number;
};
type AssignmentInput = {
  path: string;
  isApplying?: boolean;
  recentlyApplied?: boolean;
  cachedUid?: string | null;
  diskContent?: string | null;
  editorValue?: string | null;
};

const {
  ObtsReferenceError,
  buildObtsReference,
  canvasUid,
  isUid,
  markdownUid,
  newUid,
  parseObtsParams,
  parseObtsReference,
  planDuplicateUids,
  readCanvasSelection,
  selectionLines,
  serializeCanvas,
  uidAssignmentDecision,
  uidFileKind,
  withCanvasUid,
  withMarkdownUid
} = require('../obsidian-plugin/src/uid.cjs') as {
  ObtsReferenceError: new (code: string, message: string) => Error & { code: string };
  buildObtsReference: (reference: { uid?: string; path?: string; lines?: { start: number; end: number }; nodes?: string[]; vault?: string }) => string;
  canvasUid: (content: string) => string | null;
  isUid: (value: unknown) => boolean;
  markdownUid: (content: string) => string | null;
  newUid: (now?: number, randomBytes?: Uint8Array) => string;
  parseObtsParams: (params: Record<string, string>, options?: { decode?: boolean }) => Reference;
  parseObtsReference: (link: string) => Reference;
  planDuplicateUids: (entries: UidCandidates[]) => { keep: Map<string, string>; reassign: Array<{ path: string; uid: string }> };
  readCanvasSelection: (view: unknown) => string[] | null;
  selectionLines: (from: { line: number } | null, to: { line: number } | null) => { start: number; end: number } | null;
  serializeCanvas: (document: unknown) => string;
  uidAssignmentDecision: (input: AssignmentInput) => { action: 'skip' | 'defer' | 'write'; reason: string };
  uidFileKind: (path: string) => 'md' | 'canvas' | null;
  withCanvasUid: (content: string, uid: string) => string;
  withMarkdownUid: (content: string, uid: string) => string;
};

const UID = '01JF8Z3T9K4Q7X2V6MB1NC5RTA';
const CANVAS_FIXTURES = new URL('./fixtures/canvas-uid/', import.meta.url);
const fixture = async (name: string): Promise<string> => await readFile(new URL(name, CANVAS_FIXTURES), 'utf8');

const canvasWithUid = (uid: string): string => serializeCanvas({
  nodes: [{ id: 'a1', type: 'text', text: 'A', x: 0, y: 0, width: 200, height: 60 }],
  edges: [],
  metadata: { version: '1.0-1.0', frontmatter: { uid } }
});

const codeOf = (run: () => unknown): string => {
  try {
    run();
  } catch (error) {
    return (error as { code?: string }).code ?? 'no-code';
  }
  return 'no-error';
};

describe('uid format', () => {
  it('encodes a 26-character Crockford base32 ULID with the timestamp first', () => {
    const random = new Uint8Array(10);
    expect(newUid(0, random)).toBe('00000000000000000000000000');
    // 1970-01-01T00:00:00.001Z is the smallest distinct timestamp prefix.
    expect(newUid(1, random)).toBe('00000000010000000000000000');
    const uid = newUid();
    expect(uid).toHaveLength(26);
    expect(isUid(uid)).toBe(true);
    // Time-sortable: a later note sorts after an earlier one.
    expect(newUid(1_800_000_000_000, new Uint8Array(10)) > newUid(1_700_000_000_000, new Uint8Array(10))).toBe(true);
  });

  it('rejects values that are not an uppercase ULID', () => {
    for (const value of [UID.toLowerCase(), UID.slice(1), `${UID}A`, '01JF8Z3T9K4Q7X2V6MB1NC5RTI', '01JF8Z3T9K4Q7X2V6MB1NC5RTL', '01JF8Z3T9K4Q7X2V6MB1NC5RTU', '', null, 42]) {
      expect(isUid(value)).toBe(false);
    }
  });

  it('reflects reality in the random bits instead of repeating itself', () => {
    const first = newUid(1_800_000_000_000);
    const second = newUid(1_800_000_000_000);
    expect(first).not.toBe(second);
    expect(first.slice(0, 10)).toBe(second.slice(0, 10));
  });

  it('names the files that carry a uid', () => {
    expect(uidFileKind('Notes/Inbox.md')).toBe('md');
    expect(uidFileKind('Boards/Sprint.CANVAS')).toBe('canvas');
    expect(uidFileKind('assets/diagram.png')).toBeNull();
    expect(uidFileKind('folder.md.bak')).toBeNull();
  });
});

describe('uid insertion in markdown notes', () => {
  it('prepends a frontmatter block when the note has none and keeps the body', () => {
    expect(withMarkdownUid('body only\n', UID)).toBe(`---\nuid: ${UID}\n---\nbody only\n`);
  });

  it('inserts one line into existing frontmatter without touching the rest', () => {
    const note = '---\ntitle: "Quoted: title"\ntags: [a, b]\n---\nbody\n';
    const updated = withMarkdownUid(note, UID);
    expect(updated).toBe(`---\nuid: ${UID}\ntitle: "Quoted: title"\ntags: [a, b]\n---\nbody\n`);
    expect(markdownUid(updated)).toBe(UID);
  });

  it('keeps the file line ending and byte-order mark', () => {
    expect(withMarkdownUid('---\r\ntitle: x\r\n---\r\nbody\r\n', UID)).toBe(`---\r\nuid: ${UID}\r\ntitle: x\r\n---\r\nbody\r\n`);
    expect(withMarkdownUid('\uFEFF---\r\ntitle: x\r\n---\r\nbody\r\n', UID)).toBe(`\uFEFF---\r\nuid: ${UID}\r\ntitle: x\r\n---\r\nbody\r\n`);
    expect(withMarkdownUid('\uFEFFbody\r\n', UID)).toBe(`\uFEFF---\r\nuid: ${UID}\r\n---\r\nbody\r\n`);
  });

  it('leaves a note that already carries a uid exactly as it is', () => {
    const note = `---\ntitle: x\nuid: ${UID}\n---\nbody\n`;
    expect(withMarkdownUid(note, '01JF8Z3T9K4Q7X2V6MB1NC5RTB')).toBe(note);
    // A nested key is not the uid the note carries, but an existing uid wins anyway.
    expect(markdownUid('---\nuid: "01JF8Z3T9K4Q7X2V6MB1NC5RTA"\n---\n')).toBe(UID);
    expect(markdownUid('---\ntitle: x\nnested:\n  uid: 01JF8Z3T9K4Q7X2V6MB1NC5RTA\n---\n')).toBeNull();
  });

  it('treats an unterminated block as body text instead of rewriting it', () => {
    const note = '---\ntitle: x\n';
    expect(withMarkdownUid(note, UID)).toBe(`---\nuid: ${UID}\n---\n${note}`);
  });

  it('refuses anything that is not a uid', () => {
    expect(() => withMarkdownUid('body', 'not-a-uid')).toThrow(ObtsReferenceError);
  });
});

describe('uid insertion in canvases', () => {
  it('writes the canvas exactly as the bridge writes it', async () => {
    const before = await fixture('canvas-before.canvas');
    const expected = await fixture('canvas-expected.canvas');
    const updated = withCanvasUid(before, UID);
    expect(updated).toBe(expected);
    expect(canvasUid(updated)).toBe(UID);
  });

  it('reproduces the bridge serializer for the fixture it produced', async () => {
    // The fixture is `canvas.rs::serialize_canvas` output, so re-serializing it
    // must be an identity: same key order, indentation, escaping and numbers.
    const expected = await fixture('canvas-expected.canvas');
    expect(serializeCanvas(JSON.parse(expected))).toBe(expected);
    expect(expected.endsWith('\n')).toBe(false);
  });

  it('formats numbers the way serde_json does, not the way JavaScript does', () => {
    const rendered = (value: number): string => serializeCanvas({ a: [value] }).split('[')[1]!.split(']')[0]!;
    // ryu prints plain decimal inside (-5, 16] and signs its exponents.
    expect(rendered(292.5)).toBe('292.5');
    expect(rendered(-0.125)).toBe('-0.125');
    expect(rendered(0.0001)).toBe('0.0001');
    expect(rendered(0.00001)).toBe('0.00001');
    expect(rendered(0.000001)).toBe('1e-6');
    expect(rendered(2.5e-8)).toBe('2.5e-8');
    expect(rendered(1e16)).toBe('1e+16');
    expect(rendered(1e17)).toBe('1e+17');
    expect(rendered(1e21)).toBe('1e+21');
    expect(rendered(0.30000000000000004)).toBe('0.30000000000000004');
    expect(rendered(200)).toBe('200');
    expect(rendered(-460)).toBe('-460');
    expect(serializeCanvas({ a: -0 })).toBe('{\n\t"a":-0.0\n}');
  });

  it('sorts keys, keeps empty containers inline and puts one element per line for object arrays', () => {
    expect(serializeCanvas({ b: 1, a: { d: [], c: {}, e: [[1, 2]] }, F: 'x' })).toBe([
      '{',
      '\t"F":"x",',
      '\t"a":{',
      '\t\t"c":{},',
      '\t\t"d":[],',
      '\t\t"e":[',
      '\t\t\t[1,2]',
      '\t\t]',
      '\t},',
      '\t"b":1',
      '}'
    ].join('\n'));
  });

  it('escapes control characters and leaves other text as UTF-8', () => {
    expect(serializeCanvas({ text: 'a"b\\c\nd\te\u0001 ünïcode ✓' })).toBe('{\n\t"text":"a\\"b\\\\c\\nd\\te\\u0001 ünïcode ✓"\n}');
  });

  it('leaves a canvas that already carries a uid untouched', () => {
    const canvas = canvasWithUid(UID);
    expect(withCanvasUid(canvas, '01JF8Z3T9K4Q7X2V6MB1NC5RTB')).toBe(canvas);
  });

  it('creates the metadata objects it needs and keeps every other key', () => {
    const canvas = withCanvasUid('{"nodes":[],"edges":[],"x_unknown":1}', UID);
    expect(JSON.parse(canvas)).toEqual({ nodes: [], edges: [], x_unknown: 1, metadata: { frontmatter: { uid: UID } } });
    const replaced = withCanvasUid('{"nodes":[],"edges":[],"metadata":{"version":"1.0-1.0","frontmatter":{"tags":["map"]}}}', UID);
    expect(JSON.parse(replaced).metadata).toEqual({ version: '1.0-1.0', frontmatter: { tags: ['map'], uid: UID } });
  });

  it('reports a canvas it cannot parse instead of writing it', () => {
    expect(codeOf(() => withCanvasUid('not json', UID))).toBe('invalid_canvas');
    expect(codeOf(() => withCanvasUid('[]', UID))).toBe('invalid_canvas');
    expect(canvasUid('not json')).toBeNull();
  });
});

describe('obsidian://obts references', () => {
  it('builds and parses a uid reference', () => {
    const link = buildObtsReference({ uid: UID });
    expect(link).toBe(`obsidian://obts?uid=${UID}`);
    expect(parseObtsReference(link)).toEqual({ uid: UID, path: null, lines: null, nodes: null, vault: null });
  });

  it('builds and parses a path reference for a file without a uid', () => {
    const link = buildObtsReference({ path: 'Areas/Project/brief & notes.md' });
    expect(link).toBe('obsidian://obts?path=Areas%2FProject%2Fbrief%20%26%20notes.md');
    expect(parseObtsReference(link)).toEqual({ uid: null, path: 'Areas/Project/brief & notes.md', lines: null, nodes: null, vault: null });
    // A non-conformant uid falls back to the path instead of producing a dead link.
    expect(buildObtsReference({ uid: 'not-a-uid', path: 'Notes/Inbox.md' })).toBe('obsidian://obts?path=Notes%2FInbox.md');
  });

  it('carries a line range, canvas nodes and the vault name', () => {
    const lines = buildObtsReference({ uid: UID, lines: { start: 12, end: 18 } });
    expect(lines).toBe(`obsidian://obts?uid=${UID}&lines=12-18`);
    expect(parseObtsReference(lines).lines).toEqual({ start: 12, end: 18 });

    const nodes = buildObtsReference({ uid: UID, nodes: ['8f2a1c', 'b71e40'], vault: 'Vault & Co' });
    expect(nodes).toBe(`obsidian://obts?uid=${UID}&nodes=8f2a1c,b71e40&vault=Vault%20%26%20Co`);
    expect(parseObtsReference(nodes)).toEqual({ uid: UID, path: null, lines: null, nodes: ['8f2a1c', 'b71e40'], vault: 'Vault & Co' });
    // An encoded separator is accepted too, for links written by another tool.
    expect(parseObtsReference(`obsidian://obts?uid=${UID}&nodes=a1%2Cb2`).nodes).toEqual(['a1', 'b2']);
  });

  it('accepts a single line number as a one-line selection', () => {
    expect(parseObtsReference(`obsidian://obts?uid=${UID}&lines=7`).lines).toEqual({ start: 7, end: 7 });
  });

  it('rejects a link the bridge cannot resolve', () => {
    const cases: Array<[string, string]> = [
      [`https://example.com/obts?uid=${UID}`, 'not_obts_reference'],
      [`obsidian://advanced-uri?uid=${UID}`, 'not_obts_reference'],
      ['obsidian://obts?uid=', 'missing_target'],
      [`obsidian://obts?uid=${UID}&path=Notes%2FInbox.md`, 'ambiguous_target'],
      ['obsidian://obts?uid=not-a-uid', 'invalid_uid'],
      [`obsidian://obts?uid=${UID}&lines=18-12`, 'invalid_lines'],
      [`obsidian://obts?uid=${UID}&lines=0-3`, 'invalid_lines'],
      [`obsidian://obts?uid=${UID}&lines=abc`, 'invalid_lines'],
      [`obsidian://obts?uid=${UID}&nodes=a1,..%2Fescape`, 'invalid_nodes'],
      [`obsidian://obts?uid=${UID}&lines=1-2&nodes=a1`, 'conflicting_selection'],
      [`obsidian://obts?uid=${UID}&limit=10`, 'unknown_parameter'],
      [`obsidian://obts?uid=${UID}&uid=${UID}`, 'duplicate_parameter'],
      [`obsidian://obts?uid=${UID}&vault=`, 'invalid_vault'],
      ['obsidian://obts?path=%E0%A4%A', 'invalid_encoding'],
      ['', 'not_obts_reference']
    ];
    for (const [link, expected] of cases) expect([link, codeOf(() => parseObtsReference(link))]).toEqual([link, expected]);
  });

  it('validates the already-decoded parameters the protocol handler receives', () => {
    expect(parseObtsParams({ uid: UID, lines: '3-4' })).toEqual({ uid: UID, path: null, lines: { start: 3, end: 4 }, nodes: null, vault: null });
    expect(parseObtsParams({ path: 'Areas/Project & Co/brief.md' }).path).toBe('Areas/Project & Co/brief.md');
    expect(codeOf(() => parseObtsParams({ path: 'a.md', lines: '5-1' }))).toBe('invalid_lines');
  });

  it('turns an editor selection into a 1-based inclusive range', () => {
    expect(selectionLines({ line: 11 }, { line: 17 })).toEqual({ start: 12, end: 18 });
    expect(selectionLines({ line: 17 }, { line: 11 })).toEqual({ start: 12, end: 18 });
    expect(selectionLines({ line: 4 }, { line: 4 })).toEqual({ start: 5, end: 5 });
    expect(selectionLines(null, { line: 4 })).toBeNull();
  });
});

describe('canvas selection', () => {
  // Obsidian has no public canvas selection API; this is the internal view shape
  // the plugin reads. A different shape must fail here instead of quietly
  // copying a reference without the selected nodes.
  const view = {
    getViewType: () => 'canvas',
    canvas: { selection: new Set(['8f2a1c', 'b71e40']), nodes: new Map(), edges: new Map() }
  };

  it('reads the selected node ids from the internal canvas view', () => {
    expect(readCanvasSelection(view)).toEqual(['8f2a1c', 'b71e40']);
    expect(readCanvasSelection({ ...view, canvas: { ...view.canvas, selection: new Set() } })).toEqual([]);
  });

  it('reports a view it does not recognise instead of guessing', () => {
    expect(readCanvasSelection(null)).toBeNull();
    expect(readCanvasSelection({ getViewType: () => 'markdown' })).toBeNull();
    expect(readCanvasSelection({ canvas: {} })).toBeNull();
    expect(readCanvasSelection({ canvas: { selection: ['8f2a1c'] } })).toBeNull();
    expect(readCanvasSelection({ canvas: { selection: new Set(['8f2a1c', 7]) } })).toBeNull();
  });
});

describe('duplicate uids', () => {
  it('keeps the earliest created note and re-assigns the copies', () => {
    const plan = planDuplicateUids([
      { path: 'Notes/b-copy.md', uid: UID, created: '2026-12-01T10:00:00+00:00', mtime: 1 },
      { path: 'Notes/a.md', uid: UID, created: '2026-12-01T09:00:00+00:00', mtime: 9 },
      { path: 'Notes/b.md', uid: UID, created: '2026-12-01T11:00:00+00:00', mtime: 2 },
      { path: 'Notes/unique.md', uid: '01JF8Z3T9K4Q7X2V6MB1NC5RTB' }
    ]);
    expect(plan.keep.get(UID)).toBe('Notes/a.md');
    expect(plan.reassign.map((entry) => entry.path)).toEqual(['Notes/b-copy.md', 'Notes/b.md']);
    expect(plan.keep.get('01JF8Z3T9K4Q7X2V6MB1NC5RTB')).toBe('Notes/unique.md');
  });

  it('falls back to modification time, then to case-insensitive path order', () => {
    const byMtime = planDuplicateUids([
      { path: 'Notes/late.md', uid: UID, mtime: 200 },
      { path: 'Notes/early.md', uid: UID, mtime: 100 }
    ]);
    expect(byMtime.keep.get(UID)).toBe('Notes/early.md');
    const byPath = planDuplicateUids([
      { path: 'Notes/Zed.md', uid: UID },
      { path: 'Notes/apple.md', uid: UID }
    ]);
    expect(byPath.keep.get(UID)).toBe('Notes/apple.md');
    expect(byPath.reassign).toEqual([{ path: 'Notes/Zed.md', uid: UID }]);
  });

  it('ignores entries that carry no conformant uid', () => {
    expect(planDuplicateUids([{ path: 'Notes/loose.md', uid: 'not-a-uid' }]).reassign).toEqual([]);
  });
});

describe('automatic uid assignment guard', () => {
  const note = { path: 'Notes/Inbox.md', diskContent: 'body\n' };

  it('writes only to a syncable note or canvas that has no uid yet', () => {
    expect(uidAssignmentDecision(note)).toEqual({ action: 'write', reason: 'missing_uid' });
    expect(uidAssignmentDecision({ path: 'Boards/Sprint.canvas', diskContent: canvasWithUid(UID) })).toEqual({ action: 'skip', reason: 'uid_present' });
    expect(uidAssignmentDecision({ path: 'Notes/Inbox.md', diskContent: `---\nuid: ${UID}\n---\n` })).toEqual({ action: 'skip', reason: 'uid_present' });
  });

  it('never touches a file the plugin is applying or applied this session', () => {
    expect(uidAssignmentDecision({ ...note, isApplying: true })).toEqual({ action: 'skip', reason: 'applying_server_state' });
    expect(uidAssignmentDecision({ ...note, recentlyApplied: true })).toEqual({ action: 'skip', reason: 'applied_this_session' });
  });

  it('skips files that never carry a uid and files it cannot read', () => {
    expect(uidAssignmentDecision({ path: 'assets/diagram.png', diskContent: 'x' })).toEqual({ action: 'skip', reason: 'not_a_uid_file' });
    expect(uidAssignmentDecision({ path: 'Notes/Inbox.md', diskContent: null })).toEqual({ action: 'skip', reason: 'not_readable' });
    expect(uidAssignmentDecision({ path: 'Notes/Inbox.md', cachedUid: UID, diskContent: 'body\n' })).toEqual({ action: 'skip', reason: 'uid_present' });
  });

  it('waits while the editor holds newer text than the disk', () => {
    expect(uidAssignmentDecision({ ...note, editorValue: 'body with an unsaved edit\n' })).toEqual({ action: 'defer', reason: 'editor_buffer_ahead' });
    expect(uidAssignmentDecision({ ...note, editorValue: 'body\n' })).toEqual({ action: 'write', reason: 'missing_uid' });
  });
});
