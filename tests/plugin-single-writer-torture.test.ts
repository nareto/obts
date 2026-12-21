// Seeded single-writer torture test (hard rules: writing alone never conflicts,
// no local edit is lost). One writing device edits, renames, moves, tags,
// creates and deletes its own notes under `w/` and empty folders, with sync
// started at random points and edits injected while an upload or an apply is in
// flight. A second device writes only its own notes under `o/`, so the server
// has to merge, but it never touches the writer's notes.
//
// Environment:
//   OBTS_TORTURE_SEEDS   seeds to run, e.g. "1-40" or "3,7,12" (default 1-6)
//   OBTS_TORTURE_STEPS   steps per seed (default 24)
//   OBTS_TORTURE_SHRINK  "1": shrink every failing seed to a minimal sequence
//   OBTS_TORTURE_OUT     directory that receives one JSON result per seed
//   OBTS_TORTURE_REPLAY  JSON file with { seed, steps } to replay exactly
//   OBTS_TORTURE_TRANSPORT  "multipart" to force single-request uploads (default: chunked)
//   OBTS_TORTURE_DEBUG   "1": add the writer's progress stages to the trace
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';

import { afterAll, describe, expect, it } from 'vitest';

import { ObtsPluginClient } from '../src/client/core.js';
import { createObtsServer, type ObtsServer } from '../src/server/app.js';

const pluginMain = createRequire(import.meta.url)('../obsidian-plugin/src/main.cjs') as any;

// ---------------------------------------------------------------------------
// Configuration

function parseSeeds(raw: string | undefined): number[] {
  if (!raw) return Array.from({ length: 6 }, (_unused, index) => index + 1);
  return raw.split(',').flatMap((part) => {
    const [from, to] = part.split('-').map((value) => Number(value.trim()));
    if (from === undefined || !Number.isInteger(from)) return [];
    if (to === undefined) return [from];
    return Array.from({ length: to - from + 1 }, (_unused, index) => from + index);
  });
}

const SEEDS = parseSeeds(process.env.OBTS_TORTURE_SEEDS);
const STEPS = Number(process.env.OBTS_TORTURE_STEPS ?? 24);
const SHRINK = process.env.OBTS_TORTURE_SHRINK === '1';
const OUT = process.env.OBTS_TORTURE_OUT ?? null;
const REPLAY = process.env.OBTS_TORTURE_REPLAY ?? null;
/** The plugin uploads in chunks when the server offers it; "multipart" forces the single-request upload. */
const TRANSPORT = process.env.OBTS_TORTURE_TRANSPORT === 'multipart' ? 'multipart' : 'chunked';
/** Cap on shrink re-runs per failing seed; each run costs a fresh server and two devices. */
const SHRINK_RUNS = Number(process.env.OBTS_TORTURE_SHRINK_RUNS ?? 80);
/** Shrink candidates evaluated at once; each is an independent server and two devices. */
const SHRINK_PARALLEL = Number(process.env.OBTS_TORTURE_SHRINK_PARALLEL ?? 4);
/** An injected user step that waits this long is left running and the sync continues without it. */
const INJECT_DETACH_MS = 10_000;

// ---------------------------------------------------------------------------
// Steps

type Via = 'disk' | 'editor';
const HOOK_POINTS = ['snapshot', 'pre-upload', 'upload-merge', 'after-upload', 'after-pull', 'apply-start', 'apply-stage', 'apply-write', 'apply-finish'] as const;
type HookPoint = (typeof HOOK_POINTS)[number];
type SyncMode = 'hinted' | 'full' | 'poll';

type UserStep =
  | { op: 'insert'; note: string; frag: string; line: number; pos: number; newLine: boolean; via: Via }
  | { op: 'delete'; note: string; frag: string; via: Via }
  | { op: 'replace'; note: string; frag: string; by: string; via: Via }
  | { op: 'tagAdd'; note: string; tag: string }
  | { op: 'tagRemove'; note: string; tag: string }
  | { op: 'rename'; note: string; name: string }
  | { op: 'move'; note: string; folder: string }
  | { op: 'create'; note: string; folder: string; name: string; frag: string }
  | { op: 'remove'; note: string }
  | { op: 'mkdir'; folder: string }
  | { op: 'rmdir'; folder: string }
  | { op: 'open'; note: string }
  | { op: 'save' }
  | { op: 'other'; frag: string };

type Step =
  | UserStep
  | { op: 'idle' }
  | { op: 'restart' }
  | { op: 'sync'; mode: SyncMode; inject?: { point: HookPoint; steps: UserStep[] } };

function describeStep(step: Step): string {
  switch (step.op) {
    case 'insert': return `type ${step.frag} into ${step.note} (${step.newLine ? 'new line' : 'inside a line'}, via ${step.via})`;
    case 'delete': return `delete ${step.frag} from ${step.note} (via ${step.via})`;
    case 'replace': return `replace ${step.frag} by ${step.by} in ${step.note} (via ${step.via})`;
    case 'tagAdd': return `add tag ${step.tag} to ${step.note}`;
    case 'tagRemove': return `remove tag ${step.tag} from ${step.note}`;
    case 'rename': return `rename ${step.note} to ${step.name}.md`;
    case 'move': return `move ${step.note} to folder ${step.folder || '(root)'}`;
    case 'create': return `create ${step.note} as ${step.folder ? `${step.folder}/` : ''}${step.name}.md with ${step.frag}`;
    case 'remove': return `delete note ${step.note}`;
    case 'mkdir': return `create empty folder ${step.folder}`;
    case 'rmdir': return `delete empty folder ${step.folder}`;
    case 'open': return `open ${step.note} in the editor`;
    case 'save': return 'editor autosave';
    case 'other': return `other device writes ${step.frag} into its own note and syncs`;
    case 'idle': return 'idle (authoring horizons elapse)';
    case 'restart': return 'restart the writer client';
    case 'sync': return step.inject
      ? `sync (${step.mode}); at ${step.inject.point}: ${step.inject.steps.map(describeStep).join('; ')}`
      : `sync (${step.mode})`;
  }
}

// ---------------------------------------------------------------------------
// Model of what the user did. It is the single source of the expected state.

type NoteModel = { id: string; folder: string; name: string; lines: string[][]; tags: string[] };

interface UserIo {
  write(path: string, text: string): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  remove(path: string): Promise<void>;
  mkdir(path: string): Promise<void>;
  rmdir(path: string): Promise<void>;
  other(frag: string): Promise<void>;
}

const noIo: UserIo = {
  write: async () => {}, rename: async () => {}, remove: async () => {}, mkdir: async () => {}, rmdir: async () => {}, other: async () => {}
};

class Model {
  readonly notes = new Map<string, NoteModel>();
  /** Writer subfolders of `w/` the user made, by name; a folder stays when its last note leaves. */
  readonly folders = new Set<string>();
  readonly typed = new Set<string>();
  readonly removed = new Set<string>();
  /** The bytes the user (or the editor's save) last put on disk for each note. */
  readonly saved = new Map<string, string>();
  open: string | null = null;
  otherLines: string[] = [];

  static folderPath(folder: string): string { return folder ? `w/${folder}` : 'w'; }
  pathOf(note: NoteModel): string { return `${Model.folderPath(note.folder)}/${note.name}.md`; }
  noteAtPath(path: string): NoteModel | undefined { return [...this.notes.values()].find((note) => this.pathOf(note) === path); }
  render(note: NoteModel): string {
    const front = note.tags.length ? `---\ntags: [${note.tags.join(', ')}]\n---\n` : '';
    return `${front}${note.lines.map((line) => line.join(' ')).join('\n')}\n`;
  }
  openNote(): NoteModel | null { return this.open ? this.notes.get(this.open) ?? null : null; }
  dirty(): boolean {
    const note = this.openNote();
    return Boolean(note && this.saved.get(note.id) !== this.render(note));
  }
  async saveOpen(io: UserIo): Promise<void> {
    const note = this.openNote();
    if (!note || !this.dirty()) return;
    const text = this.render(note);
    this.saved.set(note.id, text);
    await io.write(this.pathOf(note), text);
  }
  async ensureFolder(folder: string, io: UserIo): Promise<void> {
    if (!folder || this.folders.has(folder)) return;
    this.folders.add(folder);
    await io.mkdir(Model.folderPath(folder));
  }
  /** Writes an edited note unless the edit went into the open editor's buffer. */
  async commitEdit(note: NoteModel, via: Via, io: UserIo): Promise<void> {
    if (via === 'editor' && this.open === note.id) return;
    const text = this.render(note);
    this.saved.set(note.id, text);
    await io.write(this.pathOf(note), text);
  }
  pathTaken(path: string): boolean { return [...this.notes.values()].some((note) => this.pathOf(note) === path); }
  fragmentsOf(note: NoteModel): string[] { return [...note.lines.flat(), ...note.tags]; }

  /** Applies one user step to the model and to the device. Returns false when the step no longer applies (shrinking). */
  async perform(step: UserStep, io: UserIo): Promise<boolean> {
    const note = 'note' in step ? this.notes.get(step.note) : undefined;
    switch (step.op) {
      case 'insert': {
        if (!note || this.typed.has(step.frag)) return false;
        if (note.lines.length === 0 || step.newLine) note.lines.splice(Math.floor(step.line * (note.lines.length + 1)), 0, [step.frag]);
        else {
          const line = note.lines[Math.floor(step.line * note.lines.length)]!;
          line.splice(Math.floor(step.pos * (line.length + 1)), 0, step.frag);
        }
        this.typed.add(step.frag);
        await this.commitEdit(note, step.via, io);
        return true;
      }
      case 'delete':
      case 'replace': {
        if (!note) return false;
        const line = note.lines.find((candidate) => candidate.includes(step.frag));
        if (!line || (step.op === 'replace' && this.typed.has(step.by))) return false;
        const index = line.indexOf(step.frag);
        if (step.op === 'replace') {
          line.splice(index, 1, step.by);
          this.typed.add(step.by);
        } else {
          line.splice(index, 1);
          if (line.length === 0) note.lines.splice(note.lines.indexOf(line), 1);
        }
        this.removed.add(step.frag);
        await this.commitEdit(note, step.via, io);
        return true;
      }
      case 'tagAdd':
      case 'tagRemove': {
        if (!note || (step.op === 'tagAdd') === note.tags.includes(step.tag)) return false;
        if (step.op === 'tagAdd' && this.typed.has(step.tag)) return false;
        // A frontmatter change is a disk write; the editor saves its buffer first.
        if (this.open === note.id) await this.saveOpen(io);
        if (step.op === 'tagAdd') {
          note.tags.push(step.tag);
          this.typed.add(step.tag);
        } else {
          note.tags.splice(note.tags.indexOf(step.tag), 1);
          this.removed.add(step.tag);
        }
        await this.commitEdit(note, 'disk', io);
        return true;
      }
      case 'rename':
      case 'move': {
        if (!note) return false;
        const target = { ...note, ...(step.op === 'rename' ? { name: step.name } : { folder: step.folder }) };
        if (this.pathOf(target) === this.pathOf(note) || this.pathTaken(this.pathOf(target))) return false;
        if (this.open === note.id) await this.saveOpen(io);
        if (step.op === 'move') await this.ensureFolder(step.folder, io);
        const from = this.pathOf(note);
        if (step.op === 'rename') note.name = step.name;
        else note.folder = step.folder;
        await io.rename(from, this.pathOf(note));
        return true;
      }
      case 'create': {
        const created: NoteModel = { id: step.note, folder: step.folder, name: step.name, lines: [[step.frag]], tags: [] };
        if (this.notes.has(step.note) || this.typed.has(step.frag) || this.pathTaken(this.pathOf(created))) return false;
        await this.ensureFolder(step.folder, io);
        this.notes.set(created.id, created);
        this.typed.add(step.frag);
        await this.commitEdit(created, 'disk', io);
        return true;
      }
      case 'remove': {
        if (!note) return false;
        if (this.open === note.id) this.open = null;
        for (const fragment of this.fragmentsOf(note)) this.removed.add(fragment);
        this.notes.delete(note.id);
        this.saved.delete(note.id);
        await io.remove(this.pathOf(note));
        return true;
      }
      case 'mkdir': {
        if (this.folders.has(step.folder)) return false;
        await this.ensureFolder(step.folder, io);
        return true;
      }
      case 'rmdir': {
        if (!this.folders.has(step.folder) || [...this.notes.values()].some((candidate) => candidate.folder === step.folder)) return false;
        this.folders.delete(step.folder);
        await io.rmdir(Model.folderPath(step.folder));
        return true;
      }
      case 'open': {
        if (!note || this.open === note.id) return false;
        await this.saveOpen(io);
        this.open = note.id;
        return true;
      }
      case 'save': {
        if (!this.dirty()) return false;
        await this.saveOpen(io);
        return true;
      }
      case 'other': {
        this.otherLines.push(step.frag);
        await io.other(step.frag);
        return true;
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Seeded generation

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function weighted<T>(rng: () => number, options: Array<[number, () => T | null]>): T {
  for (;;) {
    const live = options.filter(([weight]) => weight > 0);
    const total = live.reduce((sum, [weight]) => sum + weight, 0);
    let roll = rng() * total;
    for (const [weight, make] of live) {
      roll -= weight;
      if (roll <= 0) {
        const made = make();
        if (made !== null) return made;
        break;
      }
    }
  }
}

async function generate(seed: number, count: number): Promise<Step[]> {
  const rng = mulberry32(seed);
  const model = new Model();
  let counter = 0;
  const fresh = (prefix: string) => `${prefix}${seed}x${String(counter++).padStart(3, '0')}`;
  const pick = <T>(items: T[]): T => items[Math.floor(rng() * items.length)]!;
  const folders = ['f1', 'f2', 'f3'];
  const noteForEdit = (): NoteModel => {
    const open = model.openNote();
    return open && rng() < 0.6 ? open : pick([...model.notes.values()]);
  };
  const userStep = (allowOther: boolean): UserStep => weighted<UserStep>(rng, [
    [model.notes.size ? 30 : 0, () => {
      const note = noteForEdit();
      return { op: 'insert', note: note.id, frag: fresh('w'), line: rng(), pos: rng(), newLine: rng() < 0.3, via: model.open === note.id && rng() < 0.7 ? 'editor' : 'disk' };
    }],
    [10, () => {
      const note = noteForEdit();
      const fragment = note.lines.flat();
      return fragment.length > 1 ? { op: 'delete', note: note.id, frag: pick(fragment), via: model.open === note.id && rng() < 0.7 ? 'editor' : 'disk' } : null;
    }],
    [10, () => {
      const note = noteForEdit();
      const fragment = note.lines.flat();
      return fragment.length ? { op: 'replace', note: note.id, frag: pick(fragment), by: fresh('w'), via: model.open === note.id && rng() < 0.7 ? 'editor' : 'disk' } : null;
    }],
    [model.notes.size ? 5 : 0, () => ({ op: 'tagAdd', note: noteForEdit().id, tag: fresh('t') })],
    [3, () => {
      const note = noteForEdit();
      return note.tags.length ? { op: 'tagRemove', note: note.id, tag: pick(note.tags) } : null;
    }],
    [model.notes.size ? 5 : 0, () => ({ op: 'rename', note: noteForEdit().id, name: fresh('n') })],
    [model.notes.size ? 4 : 0, () => ({ op: 'move', note: noteForEdit().id, folder: pick(['', ...folders]) })],
    [model.notes.size < 6 ? 4 : 0, () => ({ op: 'create', note: fresh('N'), folder: pick(['', '', ...folders]), name: fresh('n'), frag: fresh('w') })],
    [model.notes.size > 1 ? 2 : 0, () => ({ op: 'remove', note: pick([...model.notes.keys()]) })],
    [2, () => {
      const free = folders.filter((folder) => !model.folders.has(folder));
      return free.length ? { op: 'mkdir', folder: pick(free) } : null;
    }],
    [2, () => {
      const empty = [...model.folders].filter((folder) => ![...model.notes.values()].some((note) => note.folder === folder));
      return empty.length ? { op: 'rmdir', folder: pick(empty) } : null;
    }],
    [model.notes.size ? 4 : 0, () => {
      const closed = [...model.notes.values()].filter((note) => note.id !== model.open);
      return closed.length ? { op: 'open', note: pick(closed).id } : null;
    }],
    [model.dirty() ? 4 : 0, () => ({ op: 'save' })],
    [allowOther ? 3 : 0, () => ({ op: 'other', frag: fresh('o') })]
  ]);
  const steps: Step[] = [];
  const add = async (step: Step) => {
    steps.push(step);
    if (step.op === 'sync') for (const injected of step.inject?.steps ?? []) await model.perform(injected, noIo);
    else if (step.op !== 'idle' && step.op !== 'restart') await model.perform(step, noIo);
  };
  await add({ op: 'create', note: 'N0', folder: '', name: 'n0', frag: fresh('w') });
  await add({ op: 'sync', mode: 'full' });
  while (steps.length < count) {
    const roll = rng();
    if (roll < 0.28) {
      const mode: SyncMode = rng() < 0.55 ? 'hinted' : rng() < 0.65 ? 'full' : 'poll';
      if (rng() < 0.8) {
        // A poll never uploads, so it only offers the pull and apply points.
        const point = pick(mode === 'poll' ? HOOK_POINTS.filter((candidate) => candidate === 'after-pull' || candidate.startsWith('apply-')) : [...HOOK_POINTS]);
        const injected: UserStep[] = [];
        const size = 1 + Math.floor(rng() * 3);
        // Applying the injected steps to the model in order keeps later picks valid.
        for (let index = 0; index < size; index += 1) {
          const step = userStep(point !== 'upload-merge');
          injected.push(step);
          await model.perform(step, noIo);
        }
        steps.push({ op: 'sync', mode, inject: { point, steps: injected } });
      } else await add({ op: 'sync', mode });
    } else if (roll < 0.32) await add({ op: 'idle' });
    else if (roll < 0.35) await add({ op: 'restart' });
    else await add(userStep(true));
  }
  return steps;
}

// ---------------------------------------------------------------------------
// World: real server, the writer and the other device

type Failure = { kind: string; step: number | 'settle'; message: string; details?: unknown };

type UploadContext = {
  commit: string | null;
  proposal_base: string | null;
  base_source: string;
  rename_pairs: Array<{ source_path: string; destination_path: string }>;
  local_main: string | null;
  server_device_ref: string | null;
  obligations: Record<string, string>;
  horizons: Array<{ base: string; touched: number; elapsed: boolean }>;
  pending_rename_pairs: Array<{ source_path: string; destination_path: string; base: string }>;
};

type ProposalRecord = {
  step: number | 'settle';
  device: 'writer' | 'other';
  commit: string;
  explicit_base: boolean;
  base: string | null;
  base_is_main: boolean | null;
  /** Writer commits the server accepted earlier that this proposal's explicit base does not contain: its own upload counts as a concurrent change. */
  own_accepted_after_base: number;
  rename_pairs: number;
  status: string;
  result_main: string | null;
  merge_ms: number;
  client?: UploadContext;
};

type RunResult = {
  seed: number;
  steps: Step[];
  failure: Failure | null;
  trace: string[];
  proposals: ProposalRecord[];
  coverage: Record<string, number>;
  notes: string[];
  ms: number;
};

async function waitFor<T>(promise: Promise<T>, ms: number): Promise<{ done: true; value: T } | { done: false }> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<{ done: false }>((resolve) => { timer = setTimeout(() => resolve({ done: false }), ms); });
  try {
    return await Promise.race([promise.then((value) => ({ done: true as const, value })), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

async function listVault(dir: string, prefix: string): Promise<{ files: string[]; dirs: string[] }> {
  const files: string[] = [];
  const dirs: string[] = [];
  const walk = async (relative: string) => {
    let entries;
    try { entries = await readdir(join(dir, relative), { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const child = `${relative}/${entry.name}`;
      if (entry.isDirectory()) { dirs.push(child); await walk(child); } else if (entry.isFile()) files.push(child);
    }
  };
  await walk(prefix);
  return { files: files.sort(), dirs: dirs.sort() };
}

const tokens = (text: string) => new Set(text.split(/[\s[\],:]+/u).filter(Boolean));

class World {
  server!: ObtsServer;
  url = '';
  vaultId = '';
  root = '';
  writerDir = '';
  otherDir = '';
  writer!: ObtsPluginClient;
  core: any;
  other!: ObtsPluginClient;
  writerDeviceId = '';
  model = new Model();
  stepIndex: number | 'settle' = 0;
  armed: { point: HookPoint; run: () => Promise<void> } | null = null;
  detached: Promise<void>[] = [];
  hints: Promise<unknown>[] = [];
  proposals: ProposalRecord[] = [];
  coverage: Record<string, number> = {};
  trace: string[] = [];
  notes: string[] = [];
  lastUpload: UploadContext | null = null;
  knownConflicts = 0;

  count(key: string) { this.coverage[key] = (this.coverage[key] ?? 0) + 1; }

  readonly labels = new Map<string, string>();
  /** Short, stable names for commits in traces: C1, C2, ... in order of first sight. */
  label(oid: string | null | undefined): string {
    if (!oid) return '-';
    let name = this.labels.get(oid);
    if (!name) { name = `C${this.labels.size + 1}`; this.labels.set(oid, name); }
    return name;
  }
  pathName(path: string): string {
    const note = this.model.noteAtPath(path);
    return note ? note.id : path;
  }

  /** One line of writer state after a sync: what it believes and which doubt it holds. */
  async stateLine(): Promise<string> {
    const main = await this.server.git.getRef(this.vaultId, 'refs/heads/main');
    const state = await this.core.readState();
    const queue = await this.core.readQueue();
    const saved = await this.core.readStaleProvenance();
    const obligations = Object.entries(saved.obligations).map(([path, value]: [string, any]) => `${this.pathName(path)}@${this.label(value.base)}`);
    const horizons = saved.horizons.map((h: any) => `${this.label(h.base)}:${h.touched.length}${h.expiry <= Date.now() ? '(elapsed)' : ''}`);
    const pairs = saved.rename_pairs.map((pair: any) => `${this.pathName(pair.destination_path)}@${this.label(pair.base)}`);
    return `      state: main=${this.label(main)} local_main=${this.label(state.local_main)} head=${this.label(state.local_head)} device_ref=${this.label(state.server_device_ref)} queue=${queue.status}${(queue.changed_paths ?? []).length ? `[hinted ${queue.changed_paths.map((path: string) => this.pathName(path)).join(', ')}]` : ''}${queue.pending_commit ? `(${this.label(queue.pending_commit)} base ${this.label(this.core.proposalBase(queue, state))})` : ''} obligations={${obligations.join(', ')}} horizons=[${horizons.join(', ')}] rename_pairs=[${pairs.join(', ')}] status=${state.status_label}`;
  }

  async start(): Promise<void> {
    this.root = await mkdtemp(join(tmpdir(), 'obts-single-writer-'));
    this.server = await createObtsServer({ dataDir: join(this.root, 'server'), sessionSecret: 'single-writer-torture-secret' }, { readiness: { autoStart: false } });
    this.url = await this.server.app.listen({ port: 0, host: '127.0.0.1' });
    const setup = await this.server.app.inject({ method: 'POST', url: '/api/v1/setup', payload: { username: 'owner', password: 'single-writer-torture-password' } });
    const headers = { cookie: setup.headers['set-cookie'], 'x-obts-csrf': setup.json().csrf_token };
    const vault = await this.server.app.inject({ method: 'POST', url: '/api/v1/vaults', headers, payload: { display_name: 'Single writer torture' } });
    this.vaultId = vault.json().vault_id as string;
    const pair = async (dir: string, deviceName: string) => {
      await mkdir(dir, { recursive: true });
      const plugin = new ObtsPluginClient(dir, { serverUrl: this.url, deviceName });
      const connection = await plugin.startOnboarding('torture');
      const approved = await this.server.app.inject({ method: 'POST', url: `/api/v1/connections/${connection.connection_id}/approve`, headers,
        payload: { selection: 'existing_vault', vault_id: this.vaultId } });
      if (approved.statusCode !== 200) throw new Error(`pairing approval failed: ${approved.statusCode}`);
      const analysis = await plugin.analyzeOnboarding(connection.connection_id, connection.connection_secret);
      await plugin.finishOnboarding({ connectionId: connection.connection_id, secret: connection.connection_secret, analysis, mode: 'use_server' });
      return plugin;
    };
    this.otherDir = join(this.root, 'other');
    this.writerDir = join(this.root, 'writer');
    this.other = await pair(this.otherDir, 'torture-other');
    await mkdir(join(this.otherDir, 'o'), { recursive: true });
    await writeFile(join(this.otherDir, 'o', 'o0.md'), 'other start\n');
    await this.other.syncOnce({ confirmInitialImport: true });
    await this.other.syncOnce({ fullAudit: true });
    this.writer = await pair(this.writerDir, 'torture-writer');
    await this.writer.syncOnce({ fullAudit: true });
    this.writerDeviceId = (await this.writer.readState()).device_id!;
    this.attach(this.writer);
    this.installServerHook();
  }

  async stop(): Promise<void> {
    this.writer?.stopDeviceStatusReports();
    this.other?.stopDeviceStatusReports();
    await this.server?.app.close();
    if (this.root) await rm(this.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }

  /** Wires the editor and the hook points into a writer client, as the Obsidian host and the watcher would. */
  attach(plugin: ObtsPluginClient): void {
    this.writer = plugin;
    const core = this.core = plugin.client as any;
    const host = core.plugin;
    const model = this.model;
    host.app.workspace = {
      getLeavesOfType: (type: string) => {
        const note = model.openNote();
        return type === 'markdown' && note
          ? [{ view: { file: { path: model.pathOf(note) }, editor: { getValue: () => model.render(note) } } }]
          : [];
      }
    };
    host.app.vault.read = async (file: { path: string }) => readFile(join(this.writerDir, file.path), 'utf8');
    host.app.vault.modify = async (file: { path: string }, text: string) => {
      const note = model.noteAtPath(file.path);
      if (note) model.saved.set(note.id, text);
      this.count('editor-flush-by-sync');
      await core.adapter.write(file.path, text);
      // Obsidian's modify event reaches the watcher asynchronously.
      this.hints.push(core.recordLocalChangeHint([file.path]).catch(() => undefined));
    };
    host.flushOpenMarkdownEditorsToDisk = (...args: any[]) => pluginMain.prototype.flushOpenMarkdownEditorsToDisk.call(host, ...args);
    const wrap = (name: string, point: HookPoint, when: 'before' | 'after') => {
      const original = core[name].bind(core);
      core[name] = async (...args: any[]) => {
        if (when === 'before') await this.fire(point);
        const result = await original(...args);
        if (when === 'after') await this.fire(point);
        return result;
      };
    };
    wrap('captureLocalFileSnapshot', 'snapshot', 'before');
    wrap('pull', 'after-pull', 'after');
    wrap('applyTargetMain', 'apply-start', 'before');
    wrap('stageRecoveryBundleFiles', 'apply-stage', 'before');
    wrap('writeTargetFilesFromJournal', 'apply-write', 'before');
    wrap('finishCommittedApply', 'apply-finish', 'before');
    const upload = core.uploadQueuedCommit.bind(core);
    core.uploadQueuedCommit = async (queue: any) => {
      this.lastUpload = await this.uploadContext(queue);
      await this.fire('pre-upload');
      const result = await upload(queue);
      await this.fire('after-upload');
      return result;
    };
    if (process.env.OBTS_TORTURE_DEBUG === '1') {
      let last = Date.now();
      plugin.setProgressListener((status, point) => {
        const now = Date.now();
        this.trace.push(`      +${now - last} ms progress ${point}: ${status}`);
        last = now;
      });
    }
    if (TRANSPORT === 'multipart') {
      const capabilities = core.syncCapabilities.bind(core);
      core.syncCapabilities = async () => {
        const found = await capabilities();
        return found && { ...found, capabilities: found.capabilities.filter((name: string) => name !== 'git-object-pack-chunks-v1') };
      };
    }
    const refOnly = core.applyRefOnly.bind(core);
    core.applyRefOnly = async (...args: any[]) => { this.count('apply-ref-only'); return refOnly(...args); };
    const stale = core.queueStaleCohort.bind(core);
    core.queueStaleCohort = async (...args: any[]) => {
      const queued = await stale(...args);
      if (queued) this.count('stale-cohort-queued');
      return queued;
    };
  }

  async uploadContext(queue: any): Promise<UploadContext> {
    const state = await this.core.readState();
    const saved = await this.core.readStaleProvenance();
    const base = this.core.proposalBase(queue, state) ?? null;
    const pairs = queue.pending_rename_pairs ?? [];
    const source = !base ? 'none'
      : pairs.length ? 'rename-pair'
        : saved.intent?.commit === queue.pending_commit ? 'stale-cohort'
          : queue.pending_proposal_base ? 'queued-proposal-base'
            : Object.hasOwn(queue, 'pending_upload_base') ? 'pending-upload-base' : 'first-upload-local-main';
    return {
      commit: queue.pending_commit ?? null,
      proposal_base: base,
      base_source: source,
      rename_pairs: pairs,
      local_main: state.local_main,
      server_device_ref: state.server_device_ref,
      obligations: Object.fromEntries(Object.entries(saved.obligations).map(([path, value]: [string, any]) => [path, value.base])),
      horizons: saved.horizons.map((horizon: any) => ({ base: horizon.base, touched: horizon.touched.length, elapsed: horizon.expiry <= Date.now() })),
      pending_rename_pairs: saved.rename_pairs.map((pair: any) => ({ source_path: pair.source_path, destination_path: pair.destination_path, base: pair.base }))
    };
  }

  installServerHook(): void {
    const sync = this.server.sync as any;
    const merge = sync.mergeDeviceCommit.bind(sync);
    sync.mergeDeviceCommit = async (...args: any[]) => {
      const [vaultId, deviceId, deviceCommit, , proposalBase, , , attestation] = args;
      const writer = deviceId === this.writerDeviceId;
      if (writer) await this.fire('upload-merge');
      const mainBefore = await this.server.git.getRef(vaultId, 'refs/heads/main');
      const mergeStarted = Date.now();
      const result = await merge(...args);
      const mergeMs = Date.now() - mergeStarted;
      const base = typeof proposalBase === 'string' ? proposalBase : null;
      let ownAfterBase = 0;
      if (writer && base) {
        for (const earlier of this.proposals) {
          if (earlier.device !== 'writer' || !['merged', 'noop'].includes(earlier.status)) continue;
          if (earlier.commit !== base && !(await this.server.git.isAncestor(vaultId, earlier.commit, base))) ownAfterBase += 1;
        }
      }
      this.trace.push(`      ${writer ? 'writer' : 'other'} proposal ${this.label(deviceCommit)}: ${result.status}, base ${base ? this.label(base) : 'implicit'} on main ${this.label(mainBefore)}${(attestation?.rename_pairs ?? []).length ? `, ${(attestation?.rename_pairs ?? []).length} rename pair(s)` : ''}${ownAfterBase ? `, base older than ${ownAfterBase} own accepted upload(s)` : ''}${typeof result.main === 'string' ? ` -> main ${this.label(result.main)}` : ''}`);
      const record: ProposalRecord = {
        step: this.stepIndex,
        device: writer ? 'writer' : 'other',
        commit: deviceCommit,
        explicit_base: base !== null,
        base,
        base_is_main: base === null ? null : base === mainBefore,
        own_accepted_after_base: ownAfterBase,
        rename_pairs: (attestation?.rename_pairs ?? []).length,
        status: result.status,
        result_main: typeof result.main === 'string' ? result.main : null,
        merge_ms: mergeMs,
        ...(writer && this.lastUpload && this.lastUpload.commit === deviceCommit ? { client: this.lastUpload } : {})
      };
      this.proposals.push(record);
      return result;
    };
  }

  async fire(point: HookPoint): Promise<void> {
    if (!this.armed || this.armed.point !== point) return;
    const armed = this.armed;
    this.armed = null;
    this.count(`fired:${point}`);
    const running = armed.run();
    const outcome = await waitFor(running, INJECT_DETACH_MS);
    if (!outcome.done) {
      this.count(`detached:${point}`);
      this.detached.push(running);
    }
  }

  userIo(): UserIo {
    const core = () => this.core;
    const hint = (paths: string[]) => { this.hints.push(core().recordLocalChangeHint(paths).catch(() => undefined)); };
    return {
      write: async (path, text) => { await core().adapter.write(path, text); hint([path]); },
      rename: async (from, to) => {
        await core().adapter.rename(from, to);
        // The watcher's rename event records lineage, as the plugin's queueRenameWatcherEvent does.
        this.hints.push(core().recordLocalRenameHint(from, to).catch(() => undefined));
      },
      remove: async (path) => { await core().adapter.remove(path); hint([path]); },
      mkdir: async (path) => {
        // A shrunk sequence may make a folder before any note made `w/`; the user's new folder creates its parent.
        const parent = path.slice(0, path.lastIndexOf('/'));
        if (parent && (await core().adapter.stat(parent))?.type !== 'folder') await core().adapter.mkdir(parent);
        await core().adapter.mkdir(path);
        hint([path]);
      },
      rmdir: async (path) => { await core().adapter.rmdir(path); hint([path]); },
      other: async (frag) => {
        this.count('other-write');
        await writeFile(join(this.otherDir, 'o', 'o0.md'), `other start\n${this.model.otherLines.join('\n')}\n`);
        try { await this.other.syncOnce({ fullAudit: true }); } catch (error: any) { this.notes.push(`other device sync failed at step ${this.stepIndex}: ${error?.code ?? error?.message}`); }
        void frag;
      }
    };
  }

  async settleHints(): Promise<void> {
    while (this.hints.length || this.detached.length) {
      const pending = [...this.hints.splice(0), ...this.detached.splice(0)];
      await Promise.allSettled(pending);
    }
  }

  async runUserSteps(steps: UserStep[], label: string): Promise<void> {
    for (const step of steps) {
      const done = await this.model.perform(step, this.userIo());
      this.trace.push(`${label}${done ? '' : '(skipped) '}${describeStep(step)}`);
    }
  }

  async sync(step: Extract<Step, { op: 'sync' }>): Promise<Failure | null> {
    if (step.inject) {
      const injected = step.inject;
      this.armed = { point: injected.point, run: () => this.runUserSteps(injected.steps, `    [during ${injected.point}] `) };
    }
    let error: any = null;
    // The plugin's attempt dispatcher clears the queued-sync flag before every attempt.
    this.core.plugin.syncQueued = false;
    try {
      if (step.mode === 'poll') await this.core.pollRemoteEventsAndApply({ deltaApply: true });
      else await this.core.syncOnce({ fullAudit: step.mode === 'full', hintedCapture: step.mode !== 'full' });
    } catch (caught) {
      error = caught;
    }
    if (this.armed) {
      const missed = this.armed;
      this.armed = null;
      this.count(`missed:${missed.point}`);
      await this.runUserSteps(step.inject!.steps, `    [after sync, ${missed.point} not reached] `);
    }
    await this.settleHints();
    try { this.trace.push(await this.stateLine()); } catch (caught: any) { this.trace.push(`      state unreadable: ${caught?.code ?? caught?.message}`); }
    return await this.checkAfterSync(error);
  }

  async checkAfterSync(error: any): Promise<Failure | null> {
    const step = this.stepIndex;
    const conflicts = (await this.server.store.snapshot()).conflicts;
    if (conflicts.length > this.knownConflicts) {
      const fresh = conflicts.slice(this.knownConflicts);
      this.knownConflicts = conflicts.length;
      const proposal = [...this.proposals].reverse().find((record) => fresh.some((conflict) => conflict.device_commit === record.commit));
      return {
        kind: 'conflict', step,
        message: `the server created ${fresh.length} conflict(s) for ${fresh.map((c) => c.device_id === this.writerDeviceId ? 'the writer' : 'the other device').join(', ')}`,
        details: { conflicts: fresh.map((c) => ({ device: c.device_id === this.writerDeviceId ? 'writer' : 'other', kind: c.conflict_kind, paths: c.affected_paths, base_is_current_main: c.base_commit === c.current_main, summary: c.validator_summary })), proposal }
      };
    }
    const state = await this.core.readState();
    const queue = await this.core.readQueue();
    if (state.last_error_code === 'conflict_review_required' || queue.status === 'conflicted') {
      return { kind: 'review', step, message: 'the writer is waiting for review', details: { last_error_code: state.last_error_code, queue_status: queue.status } };
    }
    if (error && !error.code && error.message === 'Local vault contents changed during a consistency checkpoint.') {
      // Escapes syncOnce uncaught; the Obsidian plugin then records `sync_error` and retries with
      // backoff. A user-visible error, not a conflict: counted and traced, not failed.
      this.count('uncaught-local-snapshot-changed');
      const frames = String(error.stack ?? '').split('\n').slice(1, 6).map((frame) => frame.trim().replace(/\(.*\/(main\.cjs:\d+):\d+\)/u, '($1)')).join(' < ');
      this.trace.push(`      sync threw LocalSnapshotChangedError (plugin shows sync_error and retries): ${frames}`);
      error = null;
    }
    if (error && !pluginMain.isTerminalSyncError(error?.code) && error?.code) {
      // A retryable outcome (the plugin schedules another attempt); not a failure by itself.
      this.count(`retry:${error.code}`);
      this.trace.push(`      sync ended with retryable ${error.code}`);
      error = null;
    }
    if (error) {
      return { kind: 'sync_error', step, message: `sync threw ${error?.code ?? error?.name}: ${String(error?.message ?? error).slice(0, 300)}`, details: { code: error?.code ?? null } };
    }
    if (state.last_error_code && pluginMain.isTerminalSyncError(state.last_error_code)) {
      return { kind: 'error_state', step, message: `the writer recorded ${state.last_error_code}`, details: { status: state.status_label } };
    }
    return await this.checkWriterFiles(step);
  }

  /** Folders under `w/` the user has: the ones made and kept, and those of the notes. */
  expectedFolders(): Set<string> {
    return new Set([...this.model.folders, ...[...this.model.notes.values()].map((note) => note.folder)].filter(Boolean).map(Model.folderPath));
  }

  /** OBTS must never write other bytes into the writer's files or create files there, nor bring back a folder the user deleted. */
  async checkWriterFiles(step: number | 'settle'): Promise<Failure | null> {
    const listed = await listVault(this.writerDir, 'w');
    const expectedFolders = this.expectedFolders();
    const recreated = listed.dirs.filter((folder) => !expectedFolders.has(folder));
    if (recreated.length) return { kind: 'folder_recreated', step, message: `writer folders the user deleted or never made exist: ${recreated.join(', ')}` };
    const expected = new Map([...this.model.notes.values()].map((note) => [this.model.pathOf(note), note]));
    for (const [path, note] of expected) {
      let disk: string | null = null;
      try { disk = await readFile(join(this.writerDir, path), 'utf8'); } catch { disk = null; }
      const wanted = this.model.saved.get(note.id) ?? '';
      if (disk === null) return { kind: 'device_file_missing', step, message: `${note.id} (${path}) is missing on the writer` };
      if (disk !== wanted) {
        const wantedTokens = tokens(wanted);
        const diskTokens = tokens(disk);
        return {
          kind: 'device_bytes_rewritten', step,
          message: `OBTS wrote other bytes into ${note.id} (${path}) on the writer`,
          details: { missing: [...wantedTokens].filter((t) => !diskTokens.has(t)), extra: [...diskTokens].filter((t) => !wantedTokens.has(t)) }
        };
      }
    }
    const extra = listed.files.filter((path) => !expected.has(path));
    if (extra.length) return { kind: 'device_extra_file', step, message: `unexpected writer files: ${extra.join(', ')}` };
    return null;
  }

  async idle(): Promise<void> {
    await this.core.mutateStaleProvenance(async (saved: any) => { for (const horizon of saved.horizons) horizon.expiry = Date.now() - 1; });
  }

  async restart(): Promise<void> {
    // Obsidian saves the open editor before it quits.
    await this.model.saveOpen(this.userIo());
    await this.settleHints();
    this.writer.stopDeviceStatusReports();
    const next = new ObtsPluginClient(this.writerDir, { serverUrl: this.url, deviceName: 'torture-writer' });
    await next.initialize();
    this.attach(next);
  }

  async quiesce(): Promise<Failure | null> {
    this.stepIndex = 'settle';
    await this.model.saveOpen(this.userIo());
    await this.settleHints();
    let converged = false;
    for (let round = 0; round < 6 && !converged; round += 1) {
      await this.idle();
      try { await this.other.syncOnce({ fullAudit: true }); } catch (error: any) { this.notes.push(`other device settle sync failed: ${error?.code ?? error?.message}`); }
      const failure = await this.sync({ op: 'sync', mode: 'full' });
      if (failure) return failure;
      const [state, queue] = [await this.core.readState(), await this.core.readQueue()];
      const main = await this.server.git.getRef(this.vaultId, 'refs/heads/main');
      converged = !queue.pending_commit && queue.status !== 'queued_local' && !state.last_error_code && state.local_main === main && state.local_head === state.local_main;
    }
    if (!converged) return { kind: 'no_quiescence', step: 'settle', message: `the writer did not converge with server main after 6 idle sync rounds; last ${(await this.stateLine()).trim()}` };
    const saved = await this.core.readStaleProvenance();
    const leftover = Object.keys(saved.obligations).length;
    if (leftover) this.notes.push(`${leftover} obligation(s) left at quiescence: ${Object.keys(saved.obligations).map((p) => p.replace(/[^/]+\.md$/u, '<note>')).join(', ')}`);
    const main = (await this.server.git.getRef(this.vaultId, 'refs/heads/main'))!;
    const serverPaths = (await this.server.git.listTreePaths(this.vaultId, main)).filter((path) => path.startsWith('w/'));
    const serverText = new Map<string, string>();
    for (const path of serverPaths) serverText.set(path, (await this.server.git.readBlobAtPath(this.vaultId, main, path)).toString('utf8'));
    const expected = new Map([...this.model.notes.values()].map((note) => [this.model.pathOf(note), this.model.render(note)]));
    for (const [path, text] of expected) {
      const note = this.model.noteAtPath(path)!;
      if (!serverText.has(path)) return { kind: 'server_missing_note', step: 'settle', message: `${note.id} (${path}) is missing on the server` };
      if (serverText.get(path) !== text) {
        const want = tokens(text);
        const have = tokens(serverText.get(path)!);
        return { kind: 'server_text_differs', step: 'settle', message: `server text of ${note.id} (${path}) differs from what the user typed`,
          details: { missing: [...want].filter((t) => !have.has(t)), extra: [...have].filter((t) => !want.has(t)) } };
      }
    }
    const extraServer = serverPaths.filter((path) => !expected.has(path));
    if (extraServer.length) return { kind: 'server_extra_file', step: 'settle', message: `server has writer paths the user does not: ${extraServer.join(', ')}` };
    const allServerTokens = new Set([...serverText.values()].flatMap((text) => [...tokens(text)]));
    const lost = [...this.model.typed].filter((fragment) => !this.model.removed.has(fragment) && !allServerTokens.has(fragment));
    const resurrected = [...this.model.removed].filter((fragment) => allServerTokens.has(fragment));
    if (lost.length) return { kind: 'lost_text', step: 'settle', message: `typed fragments missing on the server: ${lost.join(', ')}` };
    if (resurrected.length) return { kind: 'deleted_text_back', step: 'settle', message: `deleted fragments present on the server: ${resurrected.join(', ')}` };
    const files = await this.checkWriterFiles('settle');
    if (files) return files;
    const expectedFolders = this.expectedFolders();
    const deviceFolders = new Set((await listVault(this.writerDir, 'w')).dirs);
    const folderDiff = [...new Set([...expectedFolders, ...deviceFolders])].filter((folder) => expectedFolders.has(folder) !== deviceFolders.has(folder));
    if (folderDiff.length) return { kind: 'folder_mismatch', step: 'settle', message: `writer folders differ from the user's: ${folderDiff.join(', ')}` };
    // The other device converges too: the writer's notes reach it unchanged.
    try { await this.other.syncOnce({ fullAudit: true }); } catch (error: any) { this.notes.push(`other device final sync failed: ${error?.code ?? error?.message}`); }
    const otherFiles = (await listVault(this.otherDir, 'w')).files;
    const otherMismatch = [...new Set([...otherFiles, ...serverPaths])].filter((path) => !otherFiles.includes(path) || !serverText.has(path));
    for (const path of otherFiles) {
      if (serverText.has(path) && (await readFile(join(this.otherDir, path), 'utf8')) !== serverText.get(path)) otherMismatch.push(path);
    }
    if (otherMismatch.length) this.notes.push(`other device copy of writer notes differs from server main at quiescence: ${otherMismatch.length} path(s)`);
    return null;
  }
}

async function runSequence(seed: number, steps: Step[]): Promise<RunResult> {
  const started = Date.now();
  const world = new World();
  let failure: Failure | null = null;
  try {
    await world.start();
    world.trace.push(`(setup ${Date.now() - started} ms)`);
    for (const [index, step] of steps.entries()) {
      world.stepIndex = index;
      const stepStarted = Date.now();
      if (step.op === 'sync') {
        world.trace.push(`${index}: ${describeStep(step)}`);
        failure = await world.sync(step);
      } else if (step.op === 'idle') {
        world.trace.push(`${index}: ${describeStep(step)}`);
        await world.idle();
      } else if (step.op === 'restart') {
        world.trace.push(`${index}: ${describeStep(step)}`);
        await world.restart();
      } else {
        await world.runUserSteps([step], `${index}: `);
        await world.settleHints();
        // `other` syncs another device; its conflicts count too.
        if (step.op === 'other') failure = await world.checkAfterSync(null);
      }
      world.trace.push(`    (${Date.now() - stepStarted} ms)`);
      if (failure) break;
    }
    if (!failure) failure = await world.quiesce();
  } catch (error: any) {
    failure = { kind: 'harness_error', step: world.stepIndex, message: String(error?.stack ?? error).slice(0, 2000) };
  } finally {
    await world.stop().catch(() => undefined);
  }
  return { seed, steps, failure, trace: world.trace, proposals: world.proposals, coverage: world.coverage, notes: world.notes, ms: Date.now() - started };
}

// ---------------------------------------------------------------------------
// Shrinking: delta debugging over the top-level steps, then over injected steps.

async function shrink(seed: number, steps: Step[], kind: string): Promise<{ steps: Step[]; runs: number; result: RunResult; reproduced: number }> {
  let runs = 0;
  let best: RunResult | null = null;
  // Candidates are evaluated a batch at a time; the earliest failing candidate wins, so the
  // outcome does not depend on which run finished first.
  const firstFailing = async (candidates: Step[][]): Promise<Step[] | null> => {
    for (let start = 0; start < candidates.length && runs < SHRINK_RUNS; start += SHRINK_PARALLEL) {
      const batch = candidates.slice(start, start + Math.min(SHRINK_PARALLEL, SHRINK_RUNS - runs));
      runs += batch.length;
      const results = await Promise.all(batch.map((candidate) => runSequence(seed, candidate)));
      console.error(`[torture] seed ${seed}: shrink run ${runs}/${SHRINK_RUNS}, candidates of ${batch.map((candidate) => candidate.length).join('/')} steps, ${results.filter((result) => result.failure?.kind === kind).length} still fail`);
      const hit = results.findIndex((result) => result.failure?.kind === kind);
      if (hit >= 0) { best = results[hit]!; return batch[hit]!; }
    }
    return null;
  };
  let current = steps;
  let parts = 2;
  while (current.length >= 2 && runs < SHRINK_RUNS) {
    const chunk = Math.ceil(current.length / parts);
    const candidates: Step[][] = [];
    for (let start = 0; start < current.length; start += chunk) candidates.push([...current.slice(0, start), ...current.slice(start + chunk)]);
    const reduced = await firstFailing(candidates);
    if (reduced) { current = reduced; parts = Math.max(parts - 1, 2); continue; }
    if (chunk === 1) break;
    parts = Math.min(parts * 2, current.length);
  }
  // Drop injected steps one at a time, then try the injection as plain steps after the sync.
  for (let index = 0; index < current.length && runs < SHRINK_RUNS; index += 1) {
    const step = current[index]!;
    if (step.op !== 'sync' || !step.inject) continue;
    const injected = step.inject;
    const candidates: Step[][] = [];
    for (let inner = 0; inner < injected.steps.length && injected.steps.length > 1; inner += 1) {
      const fewer: Step = { ...step, inject: { point: injected.point, steps: injected.steps.filter((_unused, k) => k !== inner) } };
      candidates.push(current.map((existing, k) => k === index ? fewer : existing));
    }
    candidates.push([...current.slice(0, index), { op: 'sync', mode: step.mode }, ...injected.steps, ...current.slice(index + 1)]);
    const reduced = await firstFailing(candidates);
    if (reduced) { current = reduced; index -= 1; }
  }
  const final = best ?? await runSequence(seed, current);
  const again = await Promise.all(Array.from({ length: 3 }, () => runSequence(seed, current)));
  return { steps: current, runs, result: final, reproduced: again.filter((result) => result.failure?.kind === kind).length };
}

// ---------------------------------------------------------------------------
// Reporting

function formatResult(result: RunResult): string {
  const lines = [`seed ${result.seed}: ${result.failure ? `${result.failure.kind} at step ${result.failure.step}: ${result.failure.message}` : 'passed'} (${result.ms} ms)`];
  if (result.failure) {
    lines.push('trace (steps, writer state after each sync, every proposal the server received):', ...result.trace.filter((line) => !/^\s*\(\d+ ms\)$/u.test(line)).map((line) => `  ${line}`));
    if (result.failure.details) lines.push(`details: ${JSON.stringify(result.failure.details)}`);
    const writer = result.proposals.filter((p) => p.device === 'writer');
    lines.push('writer proposals:', ...writer.map((p) => `  step ${p.step}: ${p.status}, explicit base ${p.explicit_base}${p.explicit_base ? ` (is main: ${p.base_is_main}, own accepted uploads newer than base: ${p.own_accepted_after_base}, source: ${p.client?.base_source ?? '?'})` : ''}, rename pairs ${p.rename_pairs}`));
  }
  return lines.join('\n');
}

async function persist(name: string, value: unknown): Promise<void> {
  if (!OUT) return;
  await mkdir(OUT, { recursive: true });
  await writeFile(join(OUT, name), `${JSON.stringify(value, null, 2)}\n`);
}

const suiteCoverage: Record<string, number> = {};

/**
 * Minimal sequences the shrinker found (seeds 7 and 5, 28 steps). Both end in a server conflict
 * on the writer's own note during quiescence, with no other device involved. Seeds 35 and 15 (4 and
 * 6 steps) move a note into a new folder after an edit during the writer's own upload; in seed 35
 * the other device writes only its own note. Seeds 116, 73 and 107 (2, 5 and 3 steps) delete a
 * folder whose deletion is not yet on the server when an apply of the writer's own accepted commit
 * still lists it; that apply used to create the folder again (OBTS-SYNC-DIR-002). Seed 268 (2 steps)
 * deletes the folder while that apply writes, after it planned with the folder present. Seed 600
 * (6 steps) makes the folder after a rename: the rename pair proposal left the folder's creation
 * pending, the user deleted the folder while the apply of the accepted rename wrote, and the next
 * proposal used to upload the creation, so the apply of its accepted commit created the folder again.
 * Seed 193 (8 steps) renames a note while a catch-up applies the other device's earlier commit before
 * the one carrying the writer's queued rename; seed 80 (5 steps) edits a note across the same kind
 * of catch-up, whose last step used to keep the base from before the writer's own upload.
 * Seeds 242, 238, 321 and 241 (8, 7, 9 and 9 steps) move a note out of a folder and later back into
 * it: the obligations the accepted move out left on the note's old path and on the folder it emptied
 * used to survive, so the move back claimed the base from before that move (OBTS-SYNC-STALE-001).
 * Seed 449 (9 steps) moves a note into a folder and straight back before a sync, then into that
 * folder again: the undone move left an obligation on the note's path inside the folder, which the
 * capture of the folder did not take, so it kept the folder's obligation past the acceptance and
 * gave the second move the base from before that sync (OBTS-SYNC-STALE-001).
 * Seed 528 (6 steps) renames a note while the writer's own edit commit waits to upload, and renames
 * it again while the apply of that accepted commit starts: the second rename collapsed the pending
 * pair while the pre-apply upgrade evaluated it, so the pair kept the pre-upload base
 * (OBTS-SYNC-RENAME-001).
 * Seeds 612 and 627 propose a note at a base older than the writer's own upload that main
 * integrated since, through a rename pair with an own server merge in range; the own-lineage
 * claim takes local_main instead (OBTS-SYNC-OWN-001).
 */
const MINIMAL_SEQUENCES: Array<{ name: string; seed: number; steps: Step[] }> = [
  {
    name: 'an edit during the pull of an own upload, then one more edit: the next proposal claims the pre-upload base',
    seed: 7,
    steps: [
      { op: 'create', note: 'N0', folder: '', name: 'n0', frag: 'w7x000' },
      { op: 'sync', mode: 'poll' },
      { op: 'mkdir', folder: 'f1' },
      { op: 'sync', mode: 'hinted', inject: { point: 'after-pull', steps: [{ op: 'tagAdd', note: 'N0', tag: 't7x006' }] } },
      { op: 'insert', note: 'N0', frag: 'w7x007', line: 0.35698101413436234, pos: 0.4253157244529575, newLine: true, via: 'disk' }
    ]
  },
  {
    name: 'an edit while an own rename uploads, then a move and an edit: the rename pair claims the pre-upload base',
    seed: 5,
    steps: [
      { op: 'create', note: 'N0', folder: '', name: 'n0', frag: 'w5x000' },
      { op: 'sync', mode: 'poll' },
      { op: 'move', note: 'N0', folder: 'f2' },
      { op: 'sync', mode: 'hinted' },
      { op: 'rename', note: 'N0', name: 'n5x001' },
      { op: 'sync', mode: 'hinted', inject: { point: 'pre-upload', steps: [{ op: 'insert', note: 'N0', frag: 'w5x002', line: 0.9916433887556195, pos: 0.2454725073184818, newLine: true, via: 'disk' }] } },
      { op: 'move', note: 'N0', folder: '' },
      { op: 'replace', note: 'N0', frag: 'w5x002', by: 'w5x004', via: 'disk' }
    ]
  },
  {
    name: 'an editor edit during an own upload, then a move into a new folder and an edit: the rename pair keeps the pre-upload base',
    seed: 35,
    steps: [
      { op: 'create', note: 'N0', folder: '', name: 'n0', frag: 'w35x000' },
      { op: 'sync', mode: 'full', inject: { point: 'pre-upload', steps: [
        { op: 'other', frag: 'o35x013' },
        { op: 'insert', note: 'N0', frag: 'w35x014', line: 0.2942034536972642, pos: 0.747018096037209, newLine: true, via: 'editor' }
      ] } },
      { op: 'move', note: 'N0', folder: 'f1' },
      { op: 'insert', note: 'N0', frag: 'w35x020', line: 0.2223504229914397, pos: 0.8885818847920746, newLine: false, via: 'editor' }
    ]
  },
  {
    name: 'a tag removed during an own upload, then an edit and a move into a new folder: the rename pair keeps the pre-upload base',
    seed: 15,
    steps: [
      { op: 'create', note: 'N0', folder: '', name: 'n0', frag: 'w15x000' },
      { op: 'sync', mode: 'hinted' },
      { op: 'tagAdd', note: 'N0', tag: 't15x001' },
      { op: 'sync', mode: 'hinted', inject: { point: 'upload-merge', steps: [{ op: 'tagRemove', note: 'N0', tag: 't15x001' }] } },
      { op: 'replace', note: 'N0', frag: 'w15x000', by: 'w15x012', via: 'disk' },
      { op: 'move', note: 'N0', folder: 'f1' }
    ]
  },
  {
    name: 'a folder deleted after the upload that creates it: the apply of the accepted commit leaves it deleted',
    seed: 116,
    steps: [
      { op: 'mkdir', folder: 'f2' },
      { op: 'sync', mode: 'hinted', inject: { point: 'after-upload', steps: [{ op: 'rmdir', folder: 'f2' }] } }
    ]
  },
  {
    name: 'a folder deleted, then a move: the rename pair proposal leaves the folder deletion pending and the apply of its accepted commit leaves the folder deleted',
    seed: 73,
    steps: [
      { op: 'create', note: 'N0', folder: '', name: 'n0', frag: 'w73x000' },
      { op: 'mkdir', folder: 'f3' },
      { op: 'sync', mode: 'full' },
      { op: 'rmdir', folder: 'f3' },
      { op: 'move', note: 'N0', folder: 'f1' }
    ]
  },
  {
    name: 'a folder made during the snapshot and deleted before the upload of its creation: the apply of the accepted commit leaves it deleted',
    seed: 107,
    steps: [
      { op: 'create', note: 'N0', folder: '', name: 'n0', frag: 'w107x000' },
      { op: 'sync', mode: 'full', inject: { point: 'snapshot', steps: [{ op: 'mkdir', folder: 'f2' }] } },
      { op: 'rmdir', folder: 'f2' }
    ]
  },
  {
    name: 'a folder deleted while the apply of the accepted commit that creates it writes: the apply leaves it deleted',
    seed: 268,
    steps: [
      { op: 'mkdir', folder: 'f2' },
      { op: 'sync', mode: 'hinted', inject: { point: 'apply-write', steps: [{ op: 'rmdir', folder: 'f2' }] } }
    ]
  },
  {
    name: 'a folder made after a rename and deleted while the apply of the accepted rename writes: the next proposal carries the deletion, not the creation',
    seed: 600,
    steps: [
      { op: 'create', note: 'N0', folder: '', name: 'n0', frag: 'w600x000' },
      { op: 'sync', mode: 'full' },
      { op: 'sync', mode: 'hinted' },
      { op: 'rename', note: 'N0', name: 'n600x003' },
      { op: 'mkdir', folder: 'f2' },
      { op: 'sync', mode: 'hinted', inject: { point: 'apply-write', steps: [{ op: 'rmdir', folder: 'f2' }] } }
    ]
  },
  {
    name: 'a rename during a catch-up that first applies another device\'s commit, after an own rename was queued: the old name comes back',
    seed: 193,
    steps: [
      { op: 'create', note: 'N0', folder: '', name: 'n0', frag: 'w193x000' },
      { op: 'sync', mode: 'full' },
      { op: 'create', note: 'N193x002', folder: 'f1', name: 'n193x003', frag: 'w193x004' },
      { op: 'sync', mode: 'hinted', inject: { point: 'after-upload', steps: [{ op: 'rename', note: 'N193x002', name: 'n193x005' }] } },
      { op: 'other', frag: 'o193x008' },
      { op: 'sync', mode: 'poll' },
      { op: 'insert', note: 'N0', frag: 'w193x009', line: 0.604065930005163, pos: 0.38600980397313833, newLine: false, via: 'disk' },
      { op: 'sync', mode: 'full', inject: { point: 'snapshot', steps: [{ op: 'rename', note: 'N193x002', name: 'n193x010' }] } }
    ]
  },
  {
    name: 'a poll downloads another device\'s change behind a queued own commit, then an edit: the catch-up after the upload keeps the pre-upload base',
    seed: 80,
    steps: [
      { op: 'create', note: 'N0', folder: '', name: 'n0', frag: 'w80x000' },
      { op: 'other', frag: 'o80x006' },
      { op: 'sync', mode: 'hinted', inject: { point: 'apply-stage', steps: [
        { op: 'other', frag: 'o80x007' },
        { op: 'insert', note: 'N0', frag: 'w80x008', line: 0.9335385099984705, pos: 0.2412228926550597, newLine: false, via: 'editor' }
      ] } },
      { op: 'sync', mode: 'poll' },
      { op: 'insert', note: 'N0', frag: 'w80x013', line: 0.339076888281852, pos: 0.5437360575888306, newLine: true, via: 'editor' }
    ]
  },
  {
    name: 'a note moved into a folder, out to another folder, back into the first and edited: the obligations the move out left on the note and its folder survive the acceptance',
    seed: 242,
    steps: [
      { op: 'create', note: 'N0', folder: '', name: 'n0', frag: 'w242x000' },
      { op: 'sync', mode: 'hinted' },
      { op: 'move', note: 'N0', folder: 'f1' },
      { op: 'sync', mode: 'full' },
      { op: 'move', note: 'N0', folder: 'f2' },
      { op: 'sync', mode: 'full' },
      { op: 'move', note: 'N0', folder: 'f1' },
      { op: 'insert', note: 'N0', frag: 'w242x018', line: 0.5586423792410642, pos: 0.1019726493395865, newLine: false, via: 'disk' }
    ]
  },
  {
    name: 'a note created in a folder, moved out and edited, then moved back into that folder: the move out\'s obligations on the note and its folder survive the acceptance',
    seed: 238,
    steps: [
      { op: 'sync', mode: 'hinted' },
      { op: 'create', note: 'N238x004', folder: 'f1', name: 'n238x005', frag: 'w238x006' },
      { op: 'sync', mode: 'hinted' },
      { op: 'move', note: 'N238x004', folder: 'f3' },
      { op: 'sync', mode: 'hinted' },
      { op: 'insert', note: 'N238x004', frag: 'w238x011', line: 0.41870236746035516, pos: 0.9445506420452148, newLine: true, via: 'editor' },
      { op: 'move', note: 'N238x004', folder: 'f1' }
    ]
  },
  {
    name: 'a note moved into a folder and edited, moved out to the top folder, then text deleted and moved back: the move out\'s obligations survive the acceptance',
    seed: 321,
    steps: [
      { op: 'create', note: 'N0', folder: '', name: 'n0', frag: 'w321x000' },
      { op: 'sync', mode: 'hinted' },
      { op: 'move', note: 'N0', folder: 'f1' },
      { op: 'insert', note: 'N0', frag: 'w321x012', line: 0.4895657792221755, pos: 0.2059372898656875, newLine: false, via: 'disk' },
      { op: 'sync', mode: 'full' },
      { op: 'move', note: 'N0', folder: '' },
      { op: 'sync', mode: 'full' },
      { op: 'delete', note: 'N0', frag: 'w321x012', via: 'disk' },
      { op: 'move', note: 'N0', folder: 'f1' }
    ]
  },
  {
    name: 'a move injected before an upload, a second note created in the folder the first one left, then edits and a tag: the move out\'s obligations survive the acceptance',
    seed: 241,
    steps: [
      { op: 'create', note: 'N241x006', folder: 'f1', name: 'n241x007', frag: 'w241x008' },
      { op: 'sync', mode: 'full' },
      { op: 'tagAdd', note: 'N241x006', tag: 't241x013' },
      { op: 'sync', mode: 'hinted', inject: { point: 'pre-upload', steps: [{ op: 'move', note: 'N241x006', folder: 'f2' }] } },
      { op: 'create', note: 'N241x019', folder: 'f1', name: 'n241x020', frag: 'w241x021' },
      { op: 'sync', mode: 'full' },
      { op: 'insert', note: 'N241x019', frag: 'w241x027', line: 0.4825207442045212, pos: 0.05666507314890623, newLine: false, via: 'disk' },
      { op: 'sync', mode: 'full' },
      { op: 'tagAdd', note: 'N241x030', tag: 't241x034' }
    ]
  },
  {
    name: 'an edit, a move into a folder and straight back, a sync, then the move into that folder again and a tag: the undone move\'s obligation on the note\'s path inside the folder survives the acceptance',
    seed: 449,
    steps: [
      { op: 'create', note: 'N0', folder: '', name: 'n0', frag: 'w449x000' },
      { op: 'sync', mode: 'hinted' },
      { op: 'insert', note: 'N0', frag: 'w449x001', line: 0.19791443995200098, pos: 0.7586738574318588, newLine: false, via: 'disk' },
      { op: 'move', note: 'N0', folder: 'f2' },
      { op: 'move', note: 'N0', folder: '' },
      { op: 'sync', mode: 'full' },
      { op: 'move', note: 'N0', folder: 'f2' },
      { op: 'sync', mode: 'poll' },
      { op: 'tagAdd', note: 'N0', tag: 't449x010' }
    ]
  },
  {
    name: 'a rename while an own edit waits to upload, then a second rename while the apply of the accepted edit starts: the collapsed pair takes the accepted commit as base',
    seed: 528,
    steps: [
      { op: 'create', note: 'N0', folder: '', name: 'n0', frag: 'w528x000' },
      { op: 'other', frag: 'o528x004' },
      { op: 'sync', mode: 'full', inject: { point: 'after-pull', steps: [
        { op: 'insert', note: 'N0', frag: 'w528x006', line: 0.46298765460960567, pos: 0.676554593257606, newLine: false, via: 'disk' }
      ] } },
      { op: 'insert', note: 'N0', frag: 'w528x009', line: 0.7631746775005013, pos: 0.15908731427043676, newLine: false, via: 'disk' },
      { op: 'rename', note: 'N0', name: 'n528x016' },
      { op: 'sync', mode: 'hinted', inject: { point: 'apply-start', steps: [{ op: 'rename', note: 'N0', name: 'n528x018' }] } }
    ]
  },
  {
    name: 'an own upload merged with another device\'s change elsewhere, then an edit and a move into a folder: the move claims the own merge',
    seed: 612,
    steps: [
      { op: 'create', note: 'N0', folder: '', name: 'n0', frag: 'w612x000' },
      { op: 'mkdir', folder: 'f3' },
      { op: 'sync', mode: 'full' },
      { op: 'move', note: 'N0', folder: '' },
      { op: 'sync', mode: 'poll' },
      { op: 'tagAdd', note: 'N0', tag: 't612x006' },
      { op: 'rmdir', folder: 'f3' },
      { op: 'sync', mode: 'full', inject: { point: 'after-pull', steps: [{ op: 'tagRemove', note: 'N0', tag: 't612x006' }] } },
      { op: 'other', frag: 'o612x007' },
      { op: 'sync', mode: 'poll' },
      { op: 'insert', note: 'N0', frag: 'w612x009', line: 0.041834870586171746, pos: 0.8648582168389112, newLine: false, via: 'disk' },
      { op: 'move', note: 'N0', folder: 'f3' }
    ]
  },
  {
    name: 'a move during the pull of an own upload, own uploads merged with another device\'s changes elsewhere, then an edit and a rename: the rename claims the own merge',
    seed: 627,
    steps: [
      { op: 'create', note: 'N0', folder: '', name: 'n0', frag: 'w627x000' },
      { op: 'sync', mode: 'hinted', inject: { point: 'after-pull', steps: [{ op: 'move', note: 'N0', folder: 'f1' }] } },
      { op: 'other', frag: 'o627x005' },
      { op: 'sync', mode: 'hinted', inject: { point: 'snapshot', steps: [{ op: 'other', frag: 'o627x006' }, { op: 'insert', note: 'N0', frag: 'w627x008', line: 0.6919004109222442, pos: 0.023801779840141535, newLine: false, via: 'disk' }] } },
      { op: 'sync', mode: 'poll' },
      { op: 'insert', note: 'N0', frag: 'w627x010', line: 0.04162073461338878, pos: 0.839041962986812, newLine: true, via: 'disk' },
      { op: 'rename', note: 'N0', name: 'n627x013' }
    ]
  }
];

describe('single writer never conflicts and never loses text (real plugin core, real server)', () => {
  if (REPLAY) {
    it('replays a recorded sequence', async () => {
      const recorded = JSON.parse(readFileSync(REPLAY, 'utf8')) as { seed: number; steps: Step[] };
      const result = await runSequence(recorded.seed, recorded.steps);
      await persist(`replay-${recorded.seed}.json`, result);
      expect(result.failure, formatResult(result)).toBeNull();
    }, 3_600_000);
    return;
  }

  it.concurrent.each(MINIMAL_SEQUENCES)('minimal sequence: $name', async ({ seed, steps }) => {
    const result = await runSequence(seed, steps);
    await persist(`minimal-${seed}.json`, result);
    expect(result.failure, formatResult(result)).toBeNull();
  }, 3_600_000);

  it.concurrent.each(SEEDS)('seed %i', async (seed) => {
    const steps = await generate(seed, STEPS);
    const result = await runSequence(seed, steps);
    let report = formatResult(result);
    let shrunk: { steps: Step[]; runs: number; result: RunResult; reproduced: number } | null = null;
    if (result.failure && SHRINK) {
      shrunk = await shrink(seed, steps, result.failure.kind);
      report += `\n\nminimal sequence after ${shrunk.runs} runs (reproduced ${shrunk.reproduced}/3 on re-run):\n${formatResult(shrunk.result)}`;
    }
    await persist(`seed-${seed}.json`, { ...result, shrunk: shrunk ? { runs: shrunk.runs, reproduced: shrunk.reproduced, ...shrunk.result } : null });
    for (const [key, value] of Object.entries(result.coverage)) suiteCoverage[key] = (suiteCoverage[key] ?? 0) + value;
    suiteCoverage.seeds = (suiteCoverage.seeds ?? 0) + 1;
    suiteCoverage['writer-proposals'] = (suiteCoverage['writer-proposals'] ?? 0) + result.proposals.filter((p) => p.device === 'writer').length;
    suiteCoverage['writer-proposals-explicit-base'] = (suiteCoverage['writer-proposals-explicit-base'] ?? 0) + result.proposals.filter((p) => p.device === 'writer' && p.explicit_base).length;
    suiteCoverage['writer-proposals-base-older-than-own-upload'] = (suiteCoverage['writer-proposals-base-older-than-own-upload'] ?? 0) + result.proposals.filter((p) => p.device === 'writer' && p.own_accepted_after_base > 0).length;
    expect(result.failure, report).toBeNull();
  }, 3_600_000);

  afterAll(async () => {
    await persist('coverage.json', suiteCoverage);
    // A run that never edited while a sync was in flight proves nothing.
    if (suiteCoverage.seeds) expect(Object.keys(suiteCoverage).some((key) => key.startsWith('fired:')), JSON.stringify(suiteCoverage)).toBe(true);
  });
});
