import type { CommitOrigin, CommitOriginKind } from '../shared/types.js';

/** Author identities the server writes for its own commits (`serverGitEnv` sets `<actor>@obts.local`). */
const AUTHOR_ORIGINS: Record<string, CommitOriginKind> = {
  'obts-merge': 'merge',
  'obts-resolution': 'conflict_resolution',
  'obts-history': 'restore',
  'obts-name-repair': 'name_repair',
  'obts-settings': 'sync_settings',
  'obts-revert': 'revert'
};

const ORIGIN_LABELS: Record<CommitOriginKind, string> = {
  device: 'Device changes',
  merge: 'Server merge',
  conflict_resolution: 'Conflict resolution',
  restore: 'Note restore',
  revert: 'Commit revert',
  name_repair: 'Name repair',
  sync_settings: 'Sync settings',
  unknown: 'Unknown origin'
};

export type CommitOriginEvent = {
  /** `payload.decision` of the commit's `main_advanced` event. */
  decision: string | null;
  device_id: string | null;
  name_repair: boolean;
  settings_updated: boolean;
};

export type CommitOriginInput = {
  subject: string;
  body: string;
  author_name: string;
  device?: { device_id: string; device_name: string } | null;
  event?: CommitOriginEvent | null;
};

export type CommitTrailers = {
  origin: string | null;
  batch: string | null;
};

/** Reads the optional author-supplied provenance trailers a client (the Bridge batch lane) may add. */
export function parseCommitTrailers(body: string): CommitTrailers {
  const origin = /^Obts-Origin:[ \t]*(.+)$/mu.exec(body)?.[1]?.trim() ?? null;
  const batch = /^Obts-Batch:[ \t]*(\S+)$/mu.exec(body)?.[1]?.trim() ?? null;
  return { origin: origin === '' ? null : origin, batch: batch === '' ? null : batch };
}

/**
 * One canonical commit's origin, cheapest evidence first: its own trailers, then the retained
 * `main_advanced` event that produced it (which also covers commits Git reused verbatim from a device and
 * therefore never re-authored), then the server author identity, then an honest unknown.
 */
export function commitOrigin(input: CommitOriginInput): CommitOrigin {
  const trailers = parseCommitTrailers(input.body);
  const trailers_extra = {
    ...(trailers.origin ? { trailer_origin: trailers.origin } : {}),
    ...(trailers.batch ? { batch: trailers.batch } : {})
  };
  const byKind = (kind: CommitOriginKind, device?: { device_id: string; device_name: string } | null): CommitOrigin => ({
    kind,
    label: device ? `Device: ${device.device_name}` : ORIGIN_LABELS[kind],
    ...(device ? { device_id: device.device_id, device_name: device.device_name } : {}),
    ...trailers_extra
  });

  if (/^revert_of=/mu.test(input.body)) return byKind('revert');
  if (/^conflict_id=/mu.test(input.body)) return byKind('conflict_resolution');
  if (/^source_commit=/mu.test(input.body) || input.subject.startsWith('obts: restore ')) return byKind('restore');
  if (/^name_rule_version=/mu.test(input.body) || input.subject.startsWith('obts: repair file names')) return byKind('name_repair');
  if (/^root_ignore_oid=/mu.test(input.body) || input.subject.startsWith('obts: update vault sync settings')) {
    return byKind('sync_settings');
  }
  if (/^device_id=/mu.test(input.body) || input.subject.startsWith('obts: merge device changes')) {
    return byKind('device', input.device ?? null);
  }

  const event = input.event ?? null;
  if (event) {
    const device = event.device_id ? input.device ?? null : null;
    if (event.decision === 'reverted') return byKind('revert');
    if (event.decision === 'resolved') return byKind('conflict_resolution');
    if (event.decision === 'note_restored') return byKind('restore');
    if (event.name_repair) return byKind('name_repair');
    if (event.settings_updated) return byKind('sync_settings');
    if (event.decision === 'merged') return byKind('device', device);
  }

  const authorKind = AUTHOR_ORIGINS[input.author_name.trim()];
  if (authorKind) return byKind(authorKind);

  return {
    kind: 'unknown',
    label: trailers.origin ?? (input.author_name.trim() || 'Unknown origin'),
    ...trailers_extra
  };
}

/** The first commit in a newest-first scan whose `Obts-Batch` trailer is `batch`. */
export function findBatchCommit<T extends { body: string }>(commits: readonly T[], batch: string): T | null {
  return commits.find((commit) => parseCommitTrailers(commit.body).batch === batch) ?? null;
}

/** The retained `main_advanced` event that produced one canonical commit, keyed by the commit it advanced to. */
export function commitOriginEvent(payload: Record<string, unknown> | null | undefined, deviceId: string | null): CommitOriginEvent {
  const decision = typeof payload?.decision === 'string' ? payload.decision : null;
  return {
    decision,
    device_id: deviceId,
    name_repair: payload?.name_repair === true,
    settings_updated: payload?.settings_updated === true
  };
}
