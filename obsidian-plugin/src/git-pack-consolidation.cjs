const { Buffer } = require("buffer");
const path = require("path-browserify");
const createSha = require("sha.js");

const PACK_SIGNATURE = Buffer.from("PACK");
const IDX_SIGNATURE = Buffer.from([0xff, 0x74, 0x4f, 0x63]);
const CONSOLIDATED_PREFIX = "obts-pack-";
const JOURNAL_VERSION = 1;
const HASH_CHUNK_BYTES = 128 * 1024;
const CRC_CHUNK_BYTES = 256 * 1024;
const COPY_CHUNK_BYTES = 128 * 1024;
const INDEX_ENTRY_CHECKPOINT = 1024;
const DEFAULT_YIELD_BUDGET_MS = 6;
const PACK_CONSOLIDATION_CHUNK_BYTES = Object.freeze({
  hash: HASH_CHUNK_BYTES,
  crc: CRC_CHUNK_BYTES,
  copy: COPY_CHUNK_BYTES
});

const DEFAULT_POLICY = Object.freeze({
  triggerPackCount: 24,
  maxPackBytes: 8 * 1024 * 1024,
  maxSources: 256,
  factor: 2
});

class PackVerificationError extends Error {
  constructor(code) {
    super(`Git pack verification failed: ${code}.`);
    this.name = "PackVerificationError";
    this.code = code;
  }
}

class PackDeferredError extends Error {
  constructor() {
    super("Git pack consolidation deferred while a sync is waiting.");
    this.name = "PackDeferredError";
    this.code = "sync_pending";
  }
}

function nowMs() {
  return globalThis.performance && typeof globalThis.performance.now === "function"
    ? globalThis.performance.now()
    : Date.now();
}

// A pass gives the event loop a turn whenever its bounded chunks have run for
// the budget, and can defer at any chunk boundary while a sync is waiting.
// A hidden window gets no timer yields: Chromium clamps their timers to one
// per second and later one per minute, so yielding there would stretch a pass
// to minutes. Nothing types into a hidden window; deferral is still checked.
function documentHidden() {
  const document = globalThis.document;
  return Boolean(document && document.visibilityState === "hidden");
}

function createPacer(options = {}) {
  const budgetMs = Number.isFinite(options.yieldBudgetMs) && options.yieldBudgetMs > 0
    ? options.yieldBudgetMs
    : DEFAULT_YIELD_BUDGET_MS;
  const clock = typeof options.now === "function" ? options.now : nowMs;
  const onYield = typeof options.onYield === "function" ? options.onYield : null;
  let shouldDefer = typeof options.shouldDefer === "function" ? options.shouldDefer : null;
  let lastYield = clock();
  return {
    check() {
      if (shouldDefer && shouldDefer()) throw new PackDeferredError();
      if (documentHidden()) return null;
      if (clock() - lastYield < budgetMs) return null;
      if (onYield) onYield();
      return new Promise((resolve) => globalThis.setTimeout(resolve, 0)).then(() => {
        lastYield = clock();
        if (shouldDefer && shouldDefer()) throw new PackDeferredError();
      });
    },
    disarm() {
      shouldDefer = null;
    }
  };
}

async function checkpoint(pacer) {
  const wait = pacer.check();
  if (wait) await wait;
}

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    table[index] = value;
  }
  return table;
})();

function crc32Update(state, bytes, start, end) {
  let crc = state;
  for (let index = start; index < end; index += 1) crc = CRC_TABLE[(crc ^ bytes[index]) & 0xff] ^ (crc >>> 8);
  return crc;
}

function crc32(bytes) {
  return (crc32Update(-1, bytes, 0, bytes.length) ^ -1) >>> 0;
}

async function crc32UpdateChunked(state, bytes, start, end, pacer) {
  let crc = state;
  for (let offset = start; offset < end; offset += CRC_CHUNK_BYTES) {
    const stop = Math.min(end, offset + CRC_CHUNK_BYTES);
    crc = crc32Update(crc, bytes, offset, stop);
    await checkpoint(pacer);
  }
  return crc;
}

function sha1(bytes) {
  return createSha("sha1").update(bytes).digest();
}

async function sha1Chunked(bytes, pacer) {
  const hash = createSha("sha1");
  for (let offset = 0; offset < bytes.length; offset += HASH_CHUNK_BYTES) {
    hash.update(bytes.subarray(offset, Math.min(bytes.length, offset + HASH_CHUNK_BYTES)));
    await checkpoint(pacer);
  }
  return hash.digest();
}

function asBuffer(value) {
  return Buffer.isBuffer(value) ? value : Buffer.from(value);
}

function parsePackIndex(value) {
  const idx = asBuffer(value);
  if (idx.length < 8 + 1024 + 40 || !idx.subarray(0, 4).equals(IDX_SIGNATURE) || idx.readUInt32BE(4) !== 2) {
    throw new PackVerificationError("idx_header");
  }
  const count = idx.readUInt32BE(8 + 255 * 4);
  const oidStart = 8 + 1024;
  const crcStart = oidStart + count * 20;
  const offsetStart = crcStart + count * 4;
  const trailerStart = offsetStart + count * 4;
  if (idx.length !== trailerStart + 40) throw new PackVerificationError("idx_length");
  if (!sha1(idx.subarray(0, idx.length - 20)).equals(idx.subarray(idx.length - 20))) {
    throw new PackVerificationError("idx_checksum");
  }
  const entries = new Array(count);
  for (let index = 0; index < count; index += 1) {
    const oid = idx.subarray(oidStart + index * 20, oidStart + index * 20 + 20);
    if (index > 0 && Buffer.compare(entries[index - 1].oid, oid) > 0) throw new PackVerificationError("idx_order");
    const offset = idx.readUInt32BE(offsetStart + index * 4);
    if (offset & 0x80000000) throw new PackVerificationError("idx_large_offset");
    entries[index] = { oid, crc: idx.readUInt32BE(crcStart + index * 4), offset };
  }
  let cursor = 0;
  for (let byte = 0; byte < 256; byte += 1) {
    while (cursor < count && entries[cursor].oid[0] <= byte) cursor += 1;
    if (idx.readUInt32BE(8 + byte * 4) !== cursor) throw new PackVerificationError("idx_fanout");
  }
  return { entries, packChecksum: idx.subarray(trailerStart, trailerStart + 20) };
}

async function parsePackIndexChunked(value, pacer) {
  const idx = asBuffer(value);
  if (idx.length < 8 + 1024 + 40 || !idx.subarray(0, 4).equals(IDX_SIGNATURE) || idx.readUInt32BE(4) !== 2) {
    throw new PackVerificationError("idx_header");
  }
  const count = idx.readUInt32BE(8 + 255 * 4);
  const oidStart = 8 + 1024;
  const crcStart = oidStart + count * 20;
  const offsetStart = crcStart + count * 4;
  const trailerStart = offsetStart + count * 4;
  if (idx.length !== trailerStart + 40) throw new PackVerificationError("idx_length");
  if (!(await sha1Chunked(idx.subarray(0, idx.length - 20), pacer)).equals(idx.subarray(idx.length - 20))) {
    throw new PackVerificationError("idx_checksum");
  }
  const entries = new Array(count);
  for (let index = 0; index < count; index += 1) {
    const oid = idx.subarray(oidStart + index * 20, oidStart + index * 20 + 20);
    if (index > 0 && Buffer.compare(entries[index - 1].oid, oid) > 0) throw new PackVerificationError("idx_order");
    const offset = idx.readUInt32BE(offsetStart + index * 4);
    if (offset & 0x80000000) throw new PackVerificationError("idx_large_offset");
    entries[index] = { oid, crc: idx.readUInt32BE(crcStart + index * 4), offset };
    if ((index + 1) % INDEX_ENTRY_CHECKPOINT === 0) await checkpoint(pacer);
  }
  let cursor = 0;
  for (let byte = 0; byte < 256; byte += 1) {
    while (cursor < count && entries[cursor].oid[0] <= byte) cursor += 1;
    if (idx.readUInt32BE(8 + byte * 4) !== cursor) throw new PackVerificationError("idx_fanout");
  }
  return { entries, packChecksum: idx.subarray(trailerStart, trailerStart + 20) };
}

function verifyPackEnvelope(pack, index) {
  if (pack.length < 32 || !pack.subarray(0, 4).equals(PACK_SIGNATURE)) throw new PackVerificationError("pack_header");
  const version = pack.readUInt32BE(4);
  if (version !== 2 && version !== 3) throw new PackVerificationError("pack_version");
  if (pack.readUInt32BE(8) !== index.entries.length) throw new PackVerificationError("pack_object_count");
  const trailer = pack.subarray(pack.length - 20);
  if (!trailer.equals(index.packChecksum)) throw new PackVerificationError("pack_checksum");
  return trailer;
}

function packObjectBounds(pack, byOffset, position) {
  const start = byOffset[position].offset;
  const end = position + 1 < byOffset.length ? byOffset[position + 1].offset : pack.length - 20;
  if (start < 12 || end <= start || end > pack.length - 20 || (position === 0 && start !== 12)) {
    throw new PackVerificationError("pack_object_bounds");
  }
  return { start, end };
}

function verifyPackObjectEntry(pack, byOffset, position, start, end, oidAtOffset, contained, crc) {
  if (crc !== byOffset[position].crc) throw new PackVerificationError("pack_object_crc");
  const header = readEntryHeader(pack, start, end);
  let baseOid = null;
  if (header.type === OFS_DELTA) {
    baseOid = oidAtOffset.get(header.baseOffset);
    if (!baseOid) throw new PackVerificationError("pack_delta_base");
  } else if (header.type === REF_DELTA) {
    baseOid = pack.subarray(header.payloadStart - 20, header.payloadStart);
    if (!contained.has(baseOid.toString("hex"))) throw new PackVerificationError("pack_thin");
  }
  return { oid: byOffset[position].oid, crc: byOffset[position].crc, start, end, header, baseOid };
}

function verifyPack(packValue, index) {
  const pack = asBuffer(packValue);
  const trailer = verifyPackEnvelope(pack, index);
  if (!sha1(pack.subarray(0, pack.length - 20)).equals(trailer)) throw new PackVerificationError("pack_checksum");
  const byOffset = index.entries.slice().sort((left, right) => left.offset - right.offset);
  const oidAtOffset = new Map(byOffset.map((entry) => [entry.offset, entry.oid]));
  const contained = new Set(byOffset.map((entry) => entry.oid.toString("hex")));
  const objects = new Array(byOffset.length);
  for (let position = 0; position < byOffset.length; position += 1) {
    const { start, end } = packObjectBounds(pack, byOffset, position);
    const crc = crc32(pack.subarray(start, end));
    objects[position] = verifyPackObjectEntry(pack, byOffset, position, start, end, oidAtOffset, contained, crc);
  }
  return { pack, objects };
}

async function verifyPackChunked(packValue, index, pacer) {
  const pack = asBuffer(packValue);
  const trailer = verifyPackEnvelope(pack, index);
  if (!(await sha1Chunked(pack.subarray(0, pack.length - 20), pacer)).equals(trailer)) {
    throw new PackVerificationError("pack_checksum");
  }
  const byOffset = index.entries.slice().sort((left, right) => left.offset - right.offset);
  const oidAtOffset = new Map();
  const contained = new Set();
  for (let position = 0; position < byOffset.length; position += 1) {
    oidAtOffset.set(byOffset[position].offset, byOffset[position].oid);
    contained.add(byOffset[position].oid.toString("hex"));
    if ((position + 1) % INDEX_ENTRY_CHECKPOINT === 0) await checkpoint(pacer);
  }
  const objects = new Array(byOffset.length);
  for (let position = 0; position < byOffset.length; position += 1) {
    const { start, end } = packObjectBounds(pack, byOffset, position);
    const crc = (await crc32UpdateChunked(-1, pack, start, end, pacer) ^ -1) >>> 0;
    objects[position] = verifyPackObjectEntry(pack, byOffset, position, start, end, oidAtOffset, contained, crc);
    await checkpoint(pacer);
  }
  return { pack, objects };
}

const OFS_DELTA = 6;
const REF_DELTA = 7;

function readEntryHeader(pack, start, end) {
  let cursor = start;
  let byte = pack[cursor++];
  const type = (byte >> 4) & 7;
  if (type === 0 || type === 5) throw new PackVerificationError("pack_object_type");
  for (let continuation = 0; byte & 0x80; continuation += 1) {
    if (cursor >= end || continuation >= 9) throw new PackVerificationError("pack_object_header");
    byte = pack[cursor++];
  }
  const sizeEnd = cursor;
  let baseOffset = null;
  if (type === OFS_DELTA) {
    if (cursor >= end) throw new PackVerificationError("pack_object_header");
    byte = pack[cursor++];
    let distance = byte & 0x7f;
    while (byte & 0x80) {
      if (cursor >= end || distance > 0xffffff) throw new PackVerificationError("pack_object_header");
      byte = pack[cursor++];
      distance = (distance + 1) * 128 + (byte & 0x7f);
    }
    if (distance <= 0 || distance > start - 12) throw new PackVerificationError("pack_delta_base");
    baseOffset = start - distance;
  } else if (type === REF_DELTA) {
    cursor += 20;
  }
  if (cursor >= end) throw new PackVerificationError("pack_object_header");
  return { type, sizeEnd, payloadStart: cursor, baseOffset };
}

function buildPackIndex(entries, packChecksum) {
  const count = entries.length;
  const idx = Buffer.alloc(8 + 1024 + count * 28 + 40);
  IDX_SIGNATURE.copy(idx, 0);
  idx.writeUInt32BE(2, 4);
  const fanout = new Uint32Array(256);
  for (const entry of entries) fanout[entry.oid[0]] += 1;
  let running = 0;
  for (let byte = 0; byte < 256; byte += 1) {
    running += fanout[byte];
    idx.writeUInt32BE(running, 8 + byte * 4);
  }
  const oidStart = 8 + 1024;
  const crcStart = oidStart + count * 20;
  const offsetStart = crcStart + count * 4;
  entries.forEach((entry, index) => {
    entry.oid.copy(idx, oidStart + index * 20);
    idx.writeUInt32BE(entry.crc, crcStart + index * 4);
    idx.writeUInt32BE(entry.offset, offsetStart + index * 4);
  });
  packChecksum.copy(idx, offsetStart + count * 4);
  sha1(idx.subarray(0, idx.length - 20)).copy(idx, idx.length - 20);
  return idx;
}

async function buildPackIndexChunked(entries, packChecksum, pacer) {
  const count = entries.length;
  const idx = Buffer.alloc(8 + 1024 + count * 28 + 40);
  IDX_SIGNATURE.copy(idx, 0);
  idx.writeUInt32BE(2, 4);
  const fanout = new Uint32Array(256);
  for (const entry of entries) fanout[entry.oid[0]] += 1;
  let running = 0;
  for (let byte = 0; byte < 256; byte += 1) {
    running += fanout[byte];
    idx.writeUInt32BE(running, 8 + byte * 4);
  }
  const oidStart = 8 + 1024;
  const crcStart = oidStart + count * 20;
  const offsetStart = crcStart + count * 4;
  for (let index = 0; index < count; index += 1) {
    const entry = entries[index];
    entry.oid.copy(idx, oidStart + index * 20);
    idx.writeUInt32BE(entry.crc, crcStart + index * 4);
    idx.writeUInt32BE(entry.offset, offsetStart + index * 4);
    if ((index + 1) % INDEX_ENTRY_CHECKPOINT === 0) await checkpoint(pacer);
  }
  packChecksum.copy(idx, offsetStart + count * 4);
  (await sha1Chunked(idx.subarray(0, idx.length - 20), pacer)).copy(idx, idx.length - 20);
  return idx;
}

function planConsolidatedPack(sources) {
  const entries = [];
  const emitted = new Set();
  let position = 12;
  for (const source of sources) {
    for (const object of source.verified.objects) {
      const key = object.oid.toString("hex");
      if (emitted.has(key)) continue;
      emitted.add(key);
      let pieces;
      let crc = object.crc;
      if (object.header.type === OFS_DELTA) {
        const typeAndSize = Buffer.from(source.verified.pack.subarray(object.start, object.header.sizeEnd));
        typeAndSize[0] = (typeAndSize[0] & 0x8f) | (REF_DELTA << 4);
        pieces = [typeAndSize, object.baseOid, source.verified.pack.subarray(object.header.payloadStart, object.end)];
        crc = null;
      } else {
        pieces = [source.verified.pack.subarray(object.start, object.end)];
      }
      let length = 0;
      for (const piece of pieces) length += piece.length;
      entries.push({ oid: object.oid, crc, offset: position, pieces });
      position += length;
      if (position > 0x7fffffff) throw new PackVerificationError("consolidated_too_large");
    }
  }
  return { entries, position };
}

function buildConsolidatedPack(sources) {
  const { entries } = planConsolidatedPack(sources);
  const header = Buffer.alloc(12);
  PACK_SIGNATURE.copy(header, 0);
  header.writeUInt32BE(2, 4);
  const parts = [header];
  for (const entry of entries) {
    let bytes;
    if (entry.pieces.length === 1) {
      bytes = entry.pieces[0];
    } else {
      bytes = Buffer.concat(entry.pieces);
      entry.crc = crc32(bytes);
    }
    parts.push(bytes);
  }
  header.writeUInt32BE(entries.length, 8);
  const withoutTrailer = Buffer.concat(parts);
  const checksum = sha1(withoutTrailer);
  const pack = Buffer.concat([withoutTrailer, checksum]);
  entries.sort((left, right) => Buffer.compare(left.oid, right.oid));
  const idx = buildPackIndex(entries, checksum);
  return { name: `${CONSOLIDATED_PREFIX}${checksum.toString("hex")}`, pack, idx };
}

async function buildConsolidatedPackChunked(sources, pacer) {
  const { entries, position } = planConsolidatedPack(sources);
  await checkpoint(pacer);
  for (const entry of entries) {
    if (entry.crc !== null) continue;
    let state = -1;
    for (const piece of entry.pieces) state = await crc32UpdateChunked(state, piece, 0, piece.length, pacer);
    entry.crc = (state ^ -1) >>> 0;
  }
  const header = Buffer.alloc(12);
  PACK_SIGNATURE.copy(header, 0);
  header.writeUInt32BE(2, 4);
  header.writeUInt32BE(entries.length, 8);
  const pack = Buffer.allocUnsafe(position + 20);
  header.copy(pack, 0);
  const hash = createSha("sha1");
  hash.update(header);
  let cursor = 12;
  for (const entry of entries) {
    for (const piece of entry.pieces) {
      for (let offset = 0; offset < piece.length; offset += COPY_CHUNK_BYTES) {
        const end = Math.min(piece.length, offset + COPY_CHUNK_BYTES);
        piece.copy(pack, cursor, offset, end);
        hash.update(pack.subarray(cursor, cursor + (end - offset)));
        cursor += end - offset;
        await checkpoint(pacer);
      }
    }
  }
  const checksum = hash.digest();
  checksum.copy(pack, cursor);
  const sortedEntries = entries.map((entry) => ({ oid: entry.oid, crc: entry.crc, offset: entry.offset }));
  sortedEntries.sort((left, right) => Buffer.compare(left.oid, right.oid));
  const idx = await buildPackIndexChunked(sortedEntries, checksum, pacer);
  return { name: `${CONSOLIDATED_PREFIX}${checksum.toString("hex")}`, pack, idx };
}

function selectConsolidationSources(packs, policy) {
  const sorted = packs
    .filter((pack) => pack.size <= policy.maxPackBytes)
    .sort((left, right) => left.size - right.size || left.name.localeCompare(right.name));
  if (sorted.length < 2) return [];
  let split = sorted.length - 1;
  for (; split > 0; split -= 1) {
    if (sorted[split].size < policy.factor * sorted[split - 1].size) break;
  }
  if (split > 0) split += 1;
  let total = 0;
  for (let index = 0; index < split; index += 1) total += sorted[index].size;
  while (split < sorted.length && sorted[split].size < policy.factor * total) {
    total += sorted[split].size;
    split += 1;
  }
  const selected = [];
  let selectedBytes = 0;
  for (const pack of sorted.slice(0, split)) {
    if (selected.length >= policy.maxSources || selectedBytes + pack.size > policy.maxPackBytes) break;
    selected.push(pack);
    selectedBytes += pack.size;
  }
  return selected.length >= 2 ? selected : [];
}

function isNotFound(error) {
  return Boolean(error && (error.code === "ENOENT" || error.code === "NotFoundError"));
}

function createPackConsolidator(options) {
  const { fsp, gitdir, journalPath } = options;
  const policy = Object.assign({}, DEFAULT_POLICY, options.policy || {});
  const beginPackChange = typeof options.beginPackChange === "function" ? options.beginPackChange : () => () => undefined;
  const onPackRemoved = typeof options.onPackRemoved === "function" ? options.onPackRemoved : () => undefined;
  const newPacer = (extra = {}) => createPacer({
    yieldBudgetMs: options.yieldBudgetMs,
    now: options.now,
    onYield: options.onYield,
    ...extra
  });
  const packDir = path.join(gitdir, "objects", "pack");
  const packPath = (name) => path.join(packDir, `${name}.pack`);
  const idxPath = (name) => path.join(packDir, `${name}.idx`);
  let settledPackSet = null;
  let scannedForOrphans = false;

  async function readOptional(filePath) {
    try {
      return asBuffer(await fsp.readFile(filePath));
    } catch (error) {
      if (isNotFound(error)) return null;
      throw error;
    }
  }

  async function removeIfPresent(filePath) {
    try {
      await fsp.unlink(filePath);
      return true;
    } catch (error) {
      if (isNotFound(error)) return false;
      throw error;
    }
  }

  async function writeVerified(filePath, bytes) {
    await fsp.writeFile(filePath, bytes, { mode: 0o600 });
    if (typeof fsp.syncFile === "function") await fsp.syncFile(filePath);
    const persisted = await readOptional(filePath);
    if (!persisted || !persisted.equals(bytes)) throw new PackVerificationError("persisted_bytes_mismatch");
  }

  async function writeAtomicVerified(filePath, bytes) {
    const temporaryPath = `${filePath}.tmp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
    try {
      await writeVerified(temporaryPath, bytes);
      await fsp.rename(temporaryPath, filePath);
    } catch (error) {
      await removeIfPresent(temporaryPath).catch(() => undefined);
      throw error;
    }
    if (typeof fsp.syncDirectory === "function") await fsp.syncDirectory(path.dirname(filePath));
    const persisted = await readOptional(filePath);
    if (!persisted || !persisted.equals(bytes)) throw new PackVerificationError("persisted_bytes_mismatch");
  }

  async function readJournal() {
    const bytes = await readOptional(journalPath);
    if (!bytes) return null;
    try {
      const journal = JSON.parse(bytes.toString("utf8"));
      const validName = (name) => typeof name === "string" && /^[A-Za-z0-9._-]+$/u.test(name) && !name.includes("..");
      if (journal && journal.version === JOURNAL_VERSION && validName(journal.pack) && journal.pack.startsWith(CONSOLIDATED_PREFIX) &&
          Array.isArray(journal.sources) && journal.sources.every(validName) && !journal.sources.includes(journal.pack)) {
        return journal;
      }
    } catch {
      // A journal is only ever published by atomic rename; unreadable content means it never authorized deletion.
    }
    return { invalid: true };
  }

  async function removeSources(sources, published = null, pacer = null) {
    const activePacer = pacer || newPacer();
    const end = beginPackChange();
    const removed = [];
    try {
      for (const source of sources) {
        await checkpoint(activePacer);
        const sourceIdx = published ? await readOptional(idxPath(source)) : null;
        if (sourceIdx) {
          let contained = false;
          try {
            const sourceOids = (await parsePackIndexChunked(sourceIdx, activePacer)).entries;
            contained = sourceOids.every((entry) => published.has(entry.oid.toString("hex")));
          } catch (error) {
            if (!(error instanceof PackVerificationError)) throw error;
          }
          if (!contained) continue;
        }
        await removeIfPresent(idxPath(source));
        await removeIfPresent(packPath(source));
        removed.push(source);
        onPackRemoved(packPath(source));
      }
    } finally {
      end();
    }
    if (removed.length && typeof fsp.syncDirectory === "function") await fsp.syncDirectory(packDir);
    return removed;
  }

  async function publishedOids(name, pacer) {
    const idx = await readOptional(idxPath(name));
    if (!idx) return null;
    const pack = await readOptional(packPath(name));
    if (!pack) return null;
    const index = await parsePackIndexChunked(idx, pacer);
    await verifyPackChunked(pack, index, pacer);
    const oids = new Set();
    for (let position = 0; position < index.entries.length; position += 1) {
      oids.add(index.entries[position].oid.toString("hex"));
      if ((position + 1) % INDEX_ENTRY_CHECKPOINT === 0) await checkpoint(pacer);
    }
    return oids;
  }

  async function allSourcesPresent(sources) {
    for (const source of sources) {
      if (!await readOptional(idxPath(source)) || !await readOptional(packPath(source))) return false;
    }
    return true;
  }

  async function recover(pacer = newPacer()) {
    const journal = await readJournal();
    if (journal && !journal.invalid) {
      let published = null;
      try {
        published = await publishedOids(journal.pack, pacer);
      } catch (error) {
        if (!(error instanceof PackVerificationError)) throw error;
      }
      if (published) {
        await removeSources(journal.sources, published, pacer);
      } else if (await allSourcesPresent(journal.sources)) {
        await removeIfPresent(idxPath(journal.pack));
        await removeIfPresent(packPath(journal.pack));
      } else {
        throw new PackVerificationError("recovery_blocked");
      }
    }
    if (journal) await removeIfPresent(journalPath);
    if (!journal && scannedForOrphans) return;
    scannedForOrphans = true;
    const journalTemporaryPrefix = `${path.basename(journalPath)}.tmp-`;
    let journalSiblings = [];
    try {
      journalSiblings = await fsp.readdir(path.dirname(journalPath));
    } catch (error) {
      if (!isNotFound(error)) throw error;
    }
    for (const name of journalSiblings) {
      if (name.startsWith(journalTemporaryPrefix)) await removeIfPresent(path.join(path.dirname(journalPath), name));
    }
    let names;
    try {
      names = await fsp.readdir(packDir);
    } catch (error) {
      if (isNotFound(error)) return;
      throw error;
    }
    const indexed = new Set(names.filter((name) => name.endsWith(".idx")).map((name) => name.slice(0, -4)));
    for (const name of names) {
      if (!name.startsWith(CONSOLIDATED_PREFIX)) continue;
      const orphanPack = name.endsWith(".pack") && !indexed.has(name.slice(0, -5));
      if (orphanPack || name.includes(".tmp-")) await removeIfPresent(path.join(packDir, name));
    }
  }

  let inFlight = null;
  function serialized(operation) {
    // The chained value belongs to the previous operation; never pass it on.
    const current = (inFlight || Promise.resolve()).catch(() => undefined).then(() => operation());
    inFlight = current;
    return current.finally(() => {
      if (inFlight === current) inFlight = null;
    });
  }

  async function consolidatePass(pacer) {
    await checkpoint(pacer);
    await recover(pacer);
    await checkpoint(pacer);
    let names;
    try {
      names = (await fsp.readdir(packDir)).filter((name) => name.endsWith(".idx")).map((name) => name.slice(0, -4)).sort();
    } catch (error) {
      if (isNotFound(error)) return { status: "skipped", reason: "no_packs" };
      throw error;
    }
    if (names.length <= policy.triggerPackCount) return { status: "skipped", reason: "below_trigger" };
    const packSetKey = names.join("\n");
    if (settledPackSet === packSetKey) return { status: "skipped", reason: "settled" };

    const packs = [];
    for (const name of names) {
      try {
        packs.push({ name, size: (await fsp.stat(packPath(name))).size });
      } catch (error) {
        if (!isNotFound(error)) throw error;
      }
      await checkpoint(pacer);
    }
    const sources = [];
    const rejected = [];
    for (const candidate of selectConsolidationSources(packs, policy)) {
      await checkpoint(pacer);
      const [idx, pack] = [await readOptional(idxPath(candidate.name)), await readOptional(packPath(candidate.name))];
      try {
        if (!idx || !pack) throw new PackVerificationError("missing_pack_file");
        const index = await parsePackIndexChunked(idx, pacer);
        sources.push({ name: candidate.name, verified: await verifyPackChunked(pack, index, pacer) });
      } catch (error) {
        if (!(error instanceof PackVerificationError)) throw error;
        rejected.push(error.code);
      }
    }
    if (sources.length < 2) {
      settledPackSet = packSetKey;
      return { status: "skipped", reason: "no_candidates", rejected };
    }

    const consolidated = await buildConsolidatedPackChunked(sources, pacer);
    const consolidatedIndex = await parsePackIndexChunked(consolidated.idx, pacer);
    await verifyPackChunked(consolidated.pack, consolidatedIndex, pacer);
    const contained = new Set();
    for (let position = 0; position < consolidatedIndex.entries.length; position += 1) {
      contained.add(consolidatedIndex.entries[position].oid.toString("hex"));
      if ((position + 1) % INDEX_ENTRY_CHECKPOINT === 0) await checkpoint(pacer);
    }
    if (contained.size !== consolidatedIndex.entries.length) throw new PackVerificationError("consolidated_duplicate_object");
    let checked = 0;
    for (const source of sources) {
      for (const object of source.verified.objects) {
        if (!contained.has(object.oid.toString("hex"))) throw new PackVerificationError("consolidated_missing_object");
        checked += 1;
        if (checked % INDEX_ENTRY_CHECKPOINT === 0) await checkpoint(pacer);
      }
    }
    const sourceNames = sources.map((source) => source.name);
    sources.length = 0;
    if (sourceNames.includes(consolidated.name)) {
      settledPackSet = packSetKey;
      return { status: "skipped", reason: "no_candidates", rejected };
    }

    await checkpoint(pacer);
    // From the journal write on, the pass finishes the publish or rollback it
    // owns; a queued sync must not interrupt a deletion mid-commit.
    pacer.disarm();
    await writeAtomicVerified(journalPath, Buffer.from(`${JSON.stringify({ version: JOURNAL_VERSION, pack: consolidated.name, sources: sourceNames }, null, 2)}\n`));
    await writeVerified(packPath(consolidated.name), consolidated.pack);
    await writeAtomicVerified(idxPath(consolidated.name), consolidated.idx);
    const removed = await removeSources(sourceNames, contained, pacer);
    await removeIfPresent(journalPath);
    settledPackSet = null;
    return {
      status: "consolidated",
      sources: sourceNames.length,
      removed: removed.length,
      objects: consolidatedIndex.entries.length,
      bytes: consolidated.pack.length,
      rejected
    };
  }

  async function consolidate() {
    const pacer = newPacer({ shouldDefer: options.shouldDefer });
    try {
      return await consolidatePass(pacer);
    } catch (error) {
      if (error instanceof PackDeferredError) return { status: "skipped", reason: "sync_pending" };
      throw error;
    }
  }

  return {
    run: () => serialized(consolidate),
    recover: () => serialized(recover)
  };
}

module.exports = {
  DEFAULT_PACK_CONSOLIDATION_POLICY: DEFAULT_POLICY,
  PACK_CONSOLIDATION_CHUNK_BYTES,
  PackVerificationError,
  buildConsolidatedPack,
  createPackConsolidator,
  crc32,
  parsePackIndex,
  selectConsolidationSources,
  verifyPack
};
