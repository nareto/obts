import { createRequire } from 'node:module';

import { describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const { serializeCanvas, uidAssignmentDecision } = require('../obsidian-plugin/src/uid.cjs') as {
  serializeCanvas: (document: unknown) => string;
  uidAssignmentDecision: (input: {
    path: string;
    isApplying?: boolean;
    recentlyApplied?: boolean;
    cachedUid?: string | null;
    diskContent?: string | null;
    editorValue?: string | null;
  }) => { action: 'skip' | 'defer' | 'write'; reason: string };
};

// obts#80: the automatic uid pass runs on every create and modify event, so the
// decision it makes is the whole safety story of that feature. An applied file
// must never be rewritten, an addressed file must never be touched, and an
// editor holding newer text must win over the disk.

const UID = '01JF8Z3T9K4Q7X2V6MB1NC5RTA';
const canvasWithUid = (uid: string): string => serializeCanvas({
  nodes: [{ id: 'a1', type: 'text', text: 'A', x: 0, y: 0, width: 200, height: 60 }],
  edges: [],
  metadata: { version: '1.0-1.0', frontmatter: { uid } }
});
const note = { path: 'Notes/Inbox.md', diskContent: 'body\n' };

describe('automatic uid assignment guard', () => {
  it('writes only to a note or canvas that has no uid yet', () => {
    expect(uidAssignmentDecision(note)).toEqual({ action: 'write', reason: 'missing_uid' });
    expect(uidAssignmentDecision({ path: 'Boards/Sprint.canvas', diskContent: canvasWithUid(UID) })).toEqual({ action: 'skip', reason: 'uid_present' });
    expect(uidAssignmentDecision({ path: 'Notes/Inbox.md', diskContent: `---\nuid: ${UID}\n---\n` })).toEqual({ action: 'skip', reason: 'uid_present' });
    expect(uidAssignmentDecision({ path: 'Board.canvas', diskContent: '{"nodes":[],"edges":[]}' }).action).toBe('write');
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
