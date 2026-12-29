import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';

import { describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);

type LineRange = {
  start: number;
  end: number;
  startColumn: number | null;
  endColumn: number | null;
};
type Reference = {
  uid: string | null;
  path: string | null;
  lines: LineRange | null;
  nodes: string[] | null;
  vault: string | null;
};
type EditorPosition = { line: number; ch: number };
type EditorLike = {
  lineCount: () => number;
  getLine: (line: number) => string;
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
  canvasNodeEditor,
  canvasTags,
  canvasUid,
  editorPositionsForRange,
  frontmatterTimestamp,
  isUid,
  markdownUid,
  newUid,
  normalizeCanvasTag,
  parseCanvasTagInput,
  parseObtsParams,
  parseObtsReference,
  planDuplicateUids,
  readCanvasSelection,
  readCanvasTextSelection,
  referenceLineOffset,
  selectionReferenceRange,
  serializeCanvas,
  uidAssignmentDecision,
  uidFileKind,
  uniqueCanvasTags,
  withCanvasTags,
  withCanvasUid,
  withMarkdownUid
} = require('../obsidian-plugin/src/uid.cjs') as {
  ObtsReferenceError: new (code: string, message: string) => Error & { code: string };
  buildObtsReference: (reference: { uid?: string; path?: string; lines?: LineRange | { start: number; end: number }; nodes?: string[]; vault?: string }) => string;
  canvasNodeEditor: (node: unknown) => EditorLike | null;
  canvasTags: (content: string) => string[] | null;
  canvasUid: (content: string) => string | null;
  editorPositionsForRange: (editor: EditorLike, range: LineRange) => { from: EditorPosition; to: EditorPosition } | null;
  frontmatterTimestamp: (date?: Date) => string;
  isUid: (value: unknown) => boolean;
  markdownUid: (content: string) => string | null;
  newUid: (now?: number, randomBytes?: Uint8Array) => string;
  normalizeCanvasTag: (value: unknown) => string | null;
  parseCanvasTagInput: (text: unknown) => string[];
  parseObtsParams: (params: Record<string, string>, options?: { decode?: boolean }) => Reference;
  parseObtsReference: (link: string) => Reference;
  planDuplicateUids: (entries: UidCandidates[]) => { keep: Map<string, string>; reassign: Array<{ path: string; uid: string }> };
  readCanvasSelection: (view: unknown) => string[] | null;
  readCanvasTextSelection: (view: unknown) => { node: string; range: LineRange } | null;
  referenceLineOffset: (editor: EditorLike) => number;
  selectionReferenceRange: (editor: EditorLike, from: EditorPosition | null, to: EditorPosition | null) => LineRange | null;
  serializeCanvas: (document: unknown) => string;
  uidAssignmentDecision: (input: AssignmentInput) => { action: 'skip' | 'defer' | 'write'; reason: string };
  uidFileKind: (path: string) => 'md' | 'canvas' | null;
  uniqueCanvasTags: (tags: unknown) => string[];
  withCanvasTags: (content: string, tags: string[]) => string;
  withCanvasUid: (content: string, uid: string, options?: { replace?: boolean; created?: string }) => string;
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

/** A minimal editor: the interface the line/column conversion reads. */
const editorOf = (value: string): EditorLike => {
  const lines = value.split('\n');
  return { lineCount: () => lines.length, getLine: (line: number) => lines[line] ?? '' };
};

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

  it('formats created timestamps as local time with offset and whole seconds', () => {
    const when = new Date(2026, 11, 28, 12, 33, 29, 987);
    const offset = -when.getTimezoneOffset();
    const sign = offset < 0 ? '-' : '+';
    const hours = String(Math.floor(Math.abs(offset) / 60)).padStart(2, '0');
    const minutes = String(Math.abs(offset) % 60).padStart(2, '0');
    expect(frontmatterTimestamp(when)).toBe(`2026-12-28T12:33:29${sign}${hours}:${minutes}`);
    expect(frontmatterTimestamp()).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/u);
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

  it('writes created with the uid only when the canvas carries none', () => {
    const created = '2026-12-28T12:33:29+01:00';
    const bare = '{"nodes":[],"edges":[]}';
    expect(JSON.parse(withCanvasUid(bare, UID, { created }))).toEqual({
      nodes: [],
      edges: [],
      metadata: { frontmatter: { created, uid: UID } }
    });
    const existing = serializeCanvas({
      nodes: [],
      edges: [],
      metadata: { frontmatter: { created: '2026-12-01T09:12:00+00:00' } }
    });
    const kept = JSON.parse(withCanvasUid(existing, UID, { created }));
    expect(kept.metadata.frontmatter).toEqual({ created: '2026-12-01T09:12:00+00:00', uid: UID });
    // An empty created value is still a value the canvas states.
    const statedEmpty = serializeCanvas({ nodes: [], edges: [], metadata: { frontmatter: { created: '' } } });
    expect(JSON.parse(withCanvasUid(statedEmpty, UID, { created })).metadata.frontmatter.created).toBe('');
    // Without the option, as in the bulk pass or a copied reference, no date is added.
    expect(JSON.parse(withCanvasUid(bare, UID)).metadata.frontmatter).toEqual({ uid: UID });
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

const wholeLines = (start: number, end: number): LineRange => ({ start, end, startColumn: null, endColumn: null });
const characters = (start: number, startColumn: number, end: number, endColumn: number): LineRange => ({ start, startColumn, end, endColumn });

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
    expect(parseObtsReference(lines).lines).toEqual(wholeLines(12, 18));

    const nodes = buildObtsReference({ uid: UID, nodes: ['8f2a1c', 'b71e40'], vault: 'Vault & Co' });
    expect(nodes).toBe(`obsidian://obts?uid=${UID}&nodes=8f2a1c,b71e40&vault=Vault%20%26%20Co`);
    expect(parseObtsReference(nodes)).toEqual({ uid: UID, path: null, lines: null, nodes: ['8f2a1c', 'b71e40'], vault: 'Vault & Co' });
    // An encoded separator is accepted too, for links written by another tool.
    expect(parseObtsReference(`obsidian://obts?uid=${UID}&nodes=a1%2Cb2`).nodes).toEqual(['a1', 'b2']);
  });

  it('accepts a single line number as a one-line selection', () => {
    expect(parseObtsReference(`obsidian://obts?uid=${UID}&lines=7`).lines).toEqual(wholeLines(7, 7));
  });

  it('percent-decodes the line range like the node ids', () => {
    expect(parseObtsReference(`obsidian://obts?uid=${UID}&lines=12%2D18`).lines).toEqual(wholeLines(12, 18));
    expect(codeOf(() => parseObtsReference(`obsidian://obts?uid=${UID}&lines=18%2D12`))).toBe('invalid_lines');
    expect(codeOf(() => parseObtsReference(`obsidian://obts?uid=${UID}&lines=1%2D2&nodes=a1%2Cb2`))).toBe('conflicting_selection');
  });

  it('carries an exact character range with its columns', () => {
    const link = buildObtsReference({ uid: UID, lines: characters(12, 5, 12, 80) });
    expect(link).toBe(`obsidian://obts?uid=${UID}&lines=12:5-12:80`);
    expect(parseObtsReference(link).lines).toEqual(characters(12, 5, 12, 80));
    // A multi-line range, a single character, and the raw and encoded colon.
    expect(parseObtsReference(`obsidian://obts?uid=${UID}&lines=12:5-14:2`).lines).toEqual(characters(12, 5, 14, 2));
    expect(parseObtsReference(`obsidian://obts?uid=${UID}&lines=12:5-12:5`).lines).toEqual(characters(12, 5, 12, 5));
    expect(parseObtsReference(`obsidian://obts?uid=${UID}&lines=12%3A5-12%3A80`).lines).toEqual(characters(12, 5, 12, 80));
  });

  it('refuses a range whose columns or order do not make sense', () => {
    for (const value of ['12:5-14', '12-14:2', '12:5', '12:0-12:4', '12:5-12:0', '12:80-12:5', '14:2-12:5']) {
      expect([value, codeOf(() => parseObtsReference(`obsidian://obts?uid=${UID}&lines=${value}`))]).toEqual([value, 'invalid_lines']);
    }
    expect(codeOf(() => buildObtsReference({ uid: UID, lines: characters(12, 80, 12, 5) }))).toBe('invalid_lines');
    expect(codeOf(() => buildObtsReference({ uid: UID, lines: { start: 12, end: 14, startColumn: 5, endColumn: null } }))).toBe('invalid_lines');
  });

  it('addresses one canvas node\'s text with nodes plus lines', () => {
    const link = buildObtsReference({ path: 'Boards/Board.canvas', nodes: ['a1'], lines: characters(2, 1, 2, 9) });
    expect(link).toBe('obsidian://obts?path=Boards%2FBoard.canvas&lines=2:1-2:9&nodes=a1');
    expect(parseObtsReference(link)).toEqual({
      uid: null,
      path: 'Boards/Board.canvas',
      lines: characters(2, 1, 2, 9),
      nodes: ['a1'],
      vault: null
    });
    expect(parseObtsReference(`obsidian://obts?uid=${UID}&nodes=a1&lines=3`).lines).toEqual(wholeLines(3, 3));
    // A repeated id names the same node, which is what the Bridge dedups to.
    expect(parseObtsReference(`obsidian://obts?uid=${UID}&nodes=a1%2Ca1&lines=3`)).toEqual({
      uid: UID,
      path: null,
      lines: wholeLines(3, 3),
      nodes: ['a1', 'a1'],
      vault: null
    });
  });

  it('refuses to build a link with two selections', () => {
    // One node plus a range is a node text selection; several nodes have no one
    // text to address.
    expect(codeOf(() => buildObtsReference({ uid: UID, lines: wholeLines(1, 2), nodes: ['a1', 'b2'] }))).toBe('conflicting_selection');
    expect(codeOf(() => buildObtsReference({ path: 'Notes/Plan.md', lines: wholeLines(1, 2), nodes: ['a1', 'b2'] }))).toBe('conflicting_selection');
    // An empty node list is not a selection, so it cannot conflict with one.
    expect(buildObtsReference({ uid: UID, lines: { start: 1, end: 2 }, nodes: [] })).toBe(`obsidian://obts?uid=${UID}&lines=1-2`);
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
      [`obsidian://obts?uid=${UID}&lines=1-2&nodes=a1,b2`, 'conflicting_selection'],
      [`obsidian://obts?uid=${UID}&lines=1:2-3`, 'invalid_lines'],
      [`obsidian://obts?uid=${UID}&limit=10`, 'unknown_parameter'],
      [`obsidian://obts?uid=${UID}&action=obts`, 'unknown_parameter'],
      // Names every object inherits are unknown parameters, not duplicates.
      [`obsidian://obts?uid=${UID}&constructor=1`, 'unknown_parameter'],
      [`obsidian://obts?uid=${UID}&toString=1`, 'unknown_parameter'],
      [`obsidian://obts?uid=${UID}&__proto__=1`, 'unknown_parameter'],
      [`obsidian://obts?uid=${UID}&uid=${UID}`, 'duplicate_parameter'],
      [`obsidian://obts?uid=${UID}&vault=`, 'invalid_vault'],
      ['obsidian://obts?path=%E0%A4%A', 'invalid_encoding'],
      ['', 'not_obts_reference']
    ];
    for (const [link, expected] of cases) expect([link, codeOf(() => parseObtsReference(link))]).toEqual([link, expected]);
  });

  it('validates the already-decoded parameters the protocol handler receives', () => {
    expect(parseObtsParams({ uid: UID, lines: '3-4' })).toEqual({ uid: UID, path: null, lines: wholeLines(3, 4), nodes: null, vault: null });
    expect(parseObtsParams({ uid: UID, lines: '3:2-3:9' })).toEqual({ uid: UID, path: null, lines: characters(3, 2, 3, 9), nodes: null, vault: null });
    expect(parseObtsParams({ path: 'Areas/Project & Co/brief.md' }).path).toBe('Areas/Project & Co/brief.md');
    expect(codeOf(() => parseObtsParams({ path: 'a.md', lines: '5-1' }))).toBe('invalid_lines');
  });

  it('turns an editor selection into a reference range', () => {
    // A selection that covers whole lines stays a line range, and one that stops
    // at the start of a line does not include it.
    expect(selectionReferenceRange(editorOf('one\ntwo three\nfour'), { line: 0, ch: 0 }, { line: 1, ch: 9 })).toEqual(wholeLines(1, 2));
    expect(selectionReferenceRange(editorOf('one\ntwo three\nfour'), { line: 1, ch: 0 }, { line: 2, ch: 0 })).toEqual(wholeLines(2, 2));
    // Anywhere else the selection is an exact character range, swapped when it
    // was made backwards.
    expect(selectionReferenceRange(editorOf('one\ntwo three\nfour'), { line: 1, ch: 4 }, { line: 1, ch: 9 })).toEqual(characters(2, 5, 2, 9));
    expect(selectionReferenceRange(editorOf('one\ntwo three\nfour'), { line: 1, ch: 0 }, { line: 1, ch: 3 })).toEqual(characters(2, 1, 2, 3));
    expect(selectionReferenceRange(editorOf('one\ntwo three\nfour'), { line: 2, ch: 3 }, { line: 1, ch: 4 })).toEqual(characters(2, 5, 3, 3));
    // A start inside the first line and an end at a later line start runs to the
    // end of the line before it.
    expect(selectionReferenceRange(editorOf('one\ntwo three\nfour'), { line: 0, ch: 1 }, { line: 2, ch: 0 })).toEqual(characters(1, 2, 2, 9));
    expect(selectionReferenceRange(editorOf('one'), null, { line: 0, ch: 1 })).toBeNull();
  });

  it('counts selection columns in code points, not UTF-16 units', () => {
    // "é" is one code point and two UTF-16 units, the emoji two of each.
    const line = 'the café 😀 spot';
    // 12 UTF-16 units in, at the space after the emoji, is code point 12.
    expect(selectionReferenceRange(editorOf(line), { line: 0, ch: 12 }, { line: 0, ch: 16 })).toEqual(characters(1, 12, 1, 15));
    // Starting on the "é", which is the eighth code point.
    expect(selectionReferenceRange(editorOf(line), { line: 0, ch: 7 }, { line: 0, ch: 9 })).toEqual(characters(1, 8, 1, 9));
  });
});

/**
 * A canvas text node as a probed Obsidian holds it while it is being edited: the
 * editor sits at `child.editMode.editor` and `isEditing` says whether the node
 * is being edited. `tests/uid-format.test.ts` pins this shape.
 */
const canvasTextNode = (editor: unknown, overrides: Record<string, unknown> = {}) => ({
  id: 'a1',
  type: 'text',
  text: 'x',
  isEditing: true,
  child: { editMode: { editor } },
  ...overrides
});

const nodeEditor = (
  value: string,
  from: EditorPosition,
  to: EditorPosition
): EditorLike & { getSelection: () => string; getCursor: (which: string) => EditorPosition; setSelection: () => void } => {
  const lines = value.split('\n');
  return {
    lineCount: () => lines.length,
    getLine: (line: number) => lines[line] ?? '',
    getSelection: () => 'selection',
    getCursor: (which: string) => (which === 'from' ? from : to),
    setSelection: () => undefined
  };
};

describe('editor positions of a reference range', () => {
  it('maps whole lines onto the editor and clamps past its end', () => {
    const editor = editorOf('a\nbb\nccc');
    expect(editorPositionsForRange(editor, wholeLines(2, 2))).toEqual({ from: { line: 1, ch: 0 }, to: { line: 1, ch: 2 } });
    expect(editorPositionsForRange(editor, wholeLines(2, 99))).toEqual({ from: { line: 1, ch: 0 }, to: { line: 2, ch: 3 } });
  });

  it('converts code-point columns to the editor UTF-16 offsets', () => {
    const editor = editorOf('the café 😀 spot');
    // Columns 8 to 10 are "é 😀": one code point each, four UTF-16 units in all.
    expect(editorPositionsForRange(editor, characters(1, 8, 1, 10))).toEqual({ from: { line: 0, ch: 7 }, to: { line: 0, ch: 11 } });
    // A column past the end of the line stops at its end.
    expect(editorPositionsForRange(editor, characters(1, 12, 1, 99))).toEqual({ from: { line: 0, ch: 12 }, to: { line: 0, ch: 16 } });
  });

  it('refuses an editor it cannot read', () => {
    expect(editorPositionsForRange(null as unknown as EditorLike, wholeLines(1, 1))).toBeNull();
    expect(editorPositionsForRange({ lineCount: () => 0, getLine: () => '' }, wholeLines(1, 1))).toBeNull();
  });

  it('counts file lines, frontmatter included', () => {
    // Line 1 of the file is line 1 of the editor, the opening `---`, so the
    // reference base is 0 and the conversion is the identity.
    const editor = editorOf('---\nuid: 01JF8Z3T9K4Q7X2V6MB1NC5RTA\n---\nbody');
    expect(referenceLineOffset(editor)).toBe(0);
    expect(selectionReferenceRange(editor, { line: 0, ch: 0 }, { line: 1, ch: 0 })).toEqual(wholeLines(1, 1));
    expect(selectionReferenceRange(editor, { line: 3, ch: 0 }, { line: 3, ch: 4 })).toEqual(wholeLines(4, 4));
    expect(editorPositionsForRange(editor, wholeLines(1, 1))).toEqual({ from: { line: 0, ch: 0 }, to: { line: 0, ch: 3 } });
  });
});

describe('canvas text selection', () => {
  // Obsidian has no public canvas selection API; this is the internal view shape
  // a probed Obsidian holds: `canvas.selection` carries the node objects
  // themselves, each with a string `id`. A different shape must fail here
  // instead of quietly copying a reference without the selected nodes.
  const nodeObject = (id: string) => ({ id, getData: () => ({ id, type: 'text' }) });
  const view = {
    getViewType: () => 'canvas',
    canvas: { selection: new Set([nodeObject('8f2a1c'), nodeObject('b71e40')]), nodes: new Map(), edges: new Map() }
  };

  it('reads the selected node ids from the internal canvas view', () => {
    expect(readCanvasSelection(view)).toEqual(['8f2a1c', 'b71e40']);
    expect(readCanvasSelection({ ...view, canvas: { ...view.canvas, selection: new Set() } })).toEqual([]);
    // Plain ids are still accepted, for a canvas that keeps them in the set.
    expect(readCanvasSelection({ canvas: { selection: new Set(['8f2a1c']) } })).toEqual(['8f2a1c']);
  });

  it('reports a view it does not recognise instead of guessing', () => {
    expect(readCanvasSelection(null)).toBeNull();
    expect(readCanvasSelection({ getViewType: () => 'markdown' })).toBeNull();
    expect(readCanvasSelection({ canvas: {} })).toBeNull();
    expect(readCanvasSelection({ canvas: { selection: ['8f2a1c'] } })).toBeNull();
    expect(readCanvasSelection({ canvas: { selection: new Set(['8f2a1c', 7]) } })).toBeNull();
    expect(readCanvasSelection({ canvas: { selection: new Set([{ id: 7 }]) } })).toBeNull();
    expect(readCanvasSelection({ canvas: { selection: new Set([{}]) } })).toBeNull();
  });

  it('reads the range selected inside the node being edited', () => {
    const editor = nodeEditor('First line\nsecond line here', { line: 1, ch: 7 }, { line: 1, ch: 11 });
    const node = canvasTextNode(editor);
    const view = { getViewType: () => 'canvas', canvas: { nodes: new Map([['a1', node]]) } };
    expect(canvasNodeEditor(node)).toBe(editor);
    expect(readCanvasTextSelection(view)).toEqual({
      node: 'a1',
      range: { start: 2, end: 2, startColumn: 8, endColumn: 11 }
    });
  });

  it('finds the node editor at the probed place, and at the older ones after it', () => {
    const editor = nodeEditor('one', { line: 0, ch: 0 }, { line: 0, ch: 3 });
    const probed = canvasTextNode(editor);
    expect(canvasNodeEditor(probed)).toBe(editor);
    // The older spellings stay accepted, and the probed one wins when both exist.
    expect(canvasNodeEditor({ type: 'text', editor })).toBe(editor);
    expect(canvasNodeEditor({ type: 'text', child: { editor } })).toBe(editor);
    expect(canvasNodeEditor({
      type: 'text',
      editor: { lineCount: () => 1, getLine: () => 'stale' },
      child: { editMode: { editor } }
    })).toBe(editor);
    // A member that looks like an editor but cannot read lines is not one.
    expect(canvasNodeEditor({ type: 'text', child: { editMode: { editor: { getLine: () => '' } } } })).toBeNull();
  });

  it('reports nothing it cannot read instead of guessing', () => {
    const editor = nodeEditor('one', { line: 0, ch: 0 }, { line: 0, ch: 3 });
    expect(readCanvasTextSelection(null)).toBeNull();
    expect(readCanvasTextSelection({ canvas: { nodes: new Map() } })).toBeNull();
    expect(readCanvasTextSelection({ canvas: { nodes: [] } })).toBeNull();
    // Not editing, not a text node, no readable editor, and an empty selection.
    expect(readCanvasTextSelection({ canvas: { nodes: new Map([['a1', canvasTextNode(editor, { isEditing: false })]]) } })).toBeNull();
    expect(readCanvasTextSelection({ canvas: { nodes: new Map([['a1', canvasTextNode(editor, { isEditing: undefined })]]) } })).toBeNull();
    expect(readCanvasTextSelection({ canvas: { nodes: new Map([['a1', canvasTextNode(editor, { type: 'file' })]]) } })).toBeNull();
    expect(readCanvasTextSelection({ canvas: { nodes: new Map([['a1', { type: 'text', isEditing: true }]]) } })).toBeNull();
    expect(readCanvasTextSelection({
      canvas: {
        nodes: new Map([['a1', canvasTextNode({ ...editor, getSelection: () => '' })]])
      }
    })).toBeNull();
    expect(canvasNodeEditor({ type: 'text' })).toBeNull();
    expect(canvasNodeEditor(null)).toBeNull();
  });
});

describe('canvas tags', () => {
  const canvasWithTags = (tags: unknown): string => serializeCanvas({
    nodes: [{ id: 'a1', type: 'text', text: 'A', x: 0, y: 0, width: 200, height: 60 }],
    edges: [],
    metadata: {
      version: '1.0-1.0',
      frontmatter: tags === undefined
        ? { uid: UID, created_by: 'mcp_token:example_agent' }
        : { uid: UID, created_by: 'mcp_token:example_agent', tags }
    }
  });

  it('normalizes one tag: trims, drops a leading #, refuses a space and keeps / nesting', () => {
    expect(normalizeCanvasTag('  #space/work  ')).toBe('space/work');
    expect(normalizeCanvasTag('# space/work')).toBe('space/work');
    expect(normalizeCanvasTag('##Inbox')).toBe('Inbox');
    expect(normalizeCanvasTag('space work')).toBeNull();
    expect(normalizeCanvasTag('space / work')).toBeNull();
    expect(normalizeCanvasTag(' # ')).toBeNull();
    expect(normalizeCanvasTag('')).toBeNull();
    expect(normalizeCanvasTag(null)).toBeNull();
    expect(normalizeCanvasTag(42)).toBeNull();
  });

  it('parses free text into normalized tags, deduplicated case-insensitively in order', () => {
    expect(parseCanvasTagInput('  #space/work, Inbox\tSPACE/work  inbox ')).toEqual(['space/work', 'Inbox']);
    expect(parseCanvasTagInput('space/work,space/home')).toEqual(['space/work', 'space/home']);
    expect(parseCanvasTagInput('one two')).toEqual(['one', 'two']);
    expect(parseCanvasTagInput('')).toEqual([]);
    expect(parseCanvasTagInput(undefined)).toEqual([]);
    expect(uniqueCanvasTags(['#Map', 'map', ' space/work ', '', 7])).toEqual(['Map', 'space/work']);
  });

  it('reads tags from an array or a string and treats missing metadata as empty', () => {
    expect(canvasTags(canvasWithTags(['map', '#space/work', 'MAP']))).toEqual(['map', 'space/work']);
    expect(canvasTags(canvasWithTags('space/old, #inbox'))).toEqual(['space/old', 'inbox']);
    expect(canvasTags(canvasWithTags([]))).toEqual([]);
    expect(canvasTags(canvasWithTags(undefined))).toEqual([]);
    expect(canvasTags('{"nodes":[],"edges":[]}')).toEqual([]);
    expect(canvasTags('{"nodes":[],"edges":[],"metadata":{"frontmatter":null}}')).toEqual([]);
    expect(canvasTags('{"nodes":[],"edges":[],"metadata":{"frontmatter":{"tags":["map", 7, null]}}}')).toEqual(['map']);
    expect(canvasTags('not json')).toBeNull();
    expect(canvasTags('[]')).toBeNull();
  });

  it('writes only the tags list and leaves every other field byte-identical', async () => {
    const before = await fixture('canvas-expected.canvas');
    const after = withCanvasTags(before, ['map', ' #space/work ', 'MAP']);
    expect(after).toBe(before.replace('"tags":["map","ai-created"]', '"tags":["map","space/work"]'));
    const parsed = JSON.parse(after);
    expect(parsed.metadata.frontmatter.uid).toBe(UID);
    expect(parsed.metadata.frontmatter.created_by).toBe('mcp_token:example_agent');
    expect(parsed.nodes).toHaveLength(3);
    expect(parsed.edges).toHaveLength(1);
    expect(parsed.x_unknown.kept).toBe(true);
  });

  it('creates missing metadata and frontmatter and writes an empty array', () => {
    const bare = '{"nodes":[],"edges":[]}';
    const added = withCanvasTags(bare, [' #space/work ', 'space/work', 'Inbox']);
    expect(JSON.parse(added)).toEqual({ nodes: [], edges: [], metadata: { frontmatter: { tags: ['space/work', 'Inbox'] } } });
    expect(withCanvasTags(bare, [])).toContain('"tags":[]');
    // A metadata value that is not an object is replaced, as the uid write does.
    expect(JSON.parse(withCanvasTags('{"nodes":[],"metadata":null,"edges":[]}', ['map'])).metadata.frontmatter.tags).toEqual(['map']);
  });

  it('rewrites string-valued tags as an array and refuses content that is not a canvas object', () => {
    const stringTags = serializeCanvas({ nodes: [], edges: [], metadata: { frontmatter: { tags: 'space/old, inbox', uid: UID } } });
    const updated = withCanvasTags(stringTags, canvasTags(stringTags) ?? []);
    expect(JSON.parse(updated).metadata.frontmatter).toEqual({ tags: ['space/old', 'inbox'], uid: UID });
    expect(codeOf(() => withCanvasTags('not json', ['map']))).toBe('invalid_canvas');
    expect(codeOf(() => withCanvasTags('[]', ['map']))).toBe('invalid_canvas');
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

  it('keeps the uid on the file that states when it was created', () => {
    const plan = planDuplicateUids([
      { path: 'Notes/undated.md', uid: UID, mtime: 1 },
      { path: 'Notes/dated.md', uid: UID, created: '2026-12-02T09:00:00+00:00', mtime: 500 }
    ]);
    expect(plan.keep.get(UID)).toBe('Notes/dated.md');
    expect(plan.reassign).toEqual([{ path: 'Notes/undated.md', uid: UID }]);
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
