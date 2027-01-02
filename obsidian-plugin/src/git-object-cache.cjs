// Shares isomorphic-git's object cache across calls made with one client fs.
//
// Without a caller-supplied cache, isomorphic-git starts every command with an
// empty cache: each packed object read re-parses pack indexes until it finds
// the object, then reads and SHA-1 verifies the whole pack. Sharing one cache
// keeps parsed indexes across commands. Memory stays bounded:
// - decompressed delta bases (offsetCache) are dropped after every command;
// - pack buffers are trimmed to a byte budget whenever no command is running,
//   and a dropped pack is verified again when it is next read;
// - if concurrent commands keep the cache busy past a ceiling, or a command
//   fails for a reason other than a missing object, later commands start a
//   fresh cache and the old one is released once its commands finish.
//
// Pack maintenance announces itself with beginPackChange(). A read command
// that fails while a change overlapped it waits for the change to finish and
// retries against a fresh cache, as git re-scans packs when one disappears.

const CACHED_COMMANDS = [
  "readCommit",
  "readTree",
  "readBlob",
  "readObject",
  "readTag",
  "isDescendent",
  "findMergeBase",
  "packObjects",
  "walk",
  "log"
];

// These read objects one after another, which packedFirstFs relies on.
const SINGLE_OBJECT_COMMANDS = new Set(["readCommit", "readTree", "readBlob", "readObject"]);
const LOOSE_OBJECT_PATH = /objects\/([0-9a-f]{2})\/([0-9a-f]{38})$/u;
const PACK_DIRECTORY_PATH = /objects\/pack$/u;

const PENDING = Symbol("pending");
const PACK_CHANGE_RETRIES = 2;

function settledValue(promise) {
  return Promise.race([promise, Promise.resolve(PENDING)]);
}

function packfileCacheOf(cache) {
  for (const symbol of Object.getOwnPropertySymbols(cache)) {
    if (symbol.description === "PackfileCache" && cache[symbol] instanceof Map) return cache[symbol];
  }
  return null;
}

function clearOffsetCache(index) {
  for (const _ in index.offsetCache) {
    index.offsetCache = {};
    return;
  }
}

function baseName(filePath) {
  const value = String(filePath);
  return value.slice(value.lastIndexOf("/") + 1);
}

// Before every packed read, isomorphic-git checks that the Git directory is one,
// looks for a loose object and lists the packs, also when the pack is in memory.
// On a phone these are three or four native calls per object, and they made a
// walk over 2,000 commits take minutes. Once a pack index of the directory is
// loaded, all of it is answered from the index for the objects it holds.
// `onShortcut` tells the caller, who reads again without this when the pack
// turns out to be gone.
function packedFirstFs(fs, gitdir, known, onShortcut) {
  let packedIn = null;
  return {
    promises: {
      ...fs.promises,
      async stat(filePath) {
        if (filePath === gitdir && known.keys().next().value?.startsWith(`${gitdir}/`)) {
          return { isFile: () => false, isDirectory: () => true };
        }
        return await fs.promises.stat(filePath);
      },
      async readFile(filePath, readOptions) {
        const loose = LOOSE_OBJECT_PATH.exec(String(filePath));
        if (loose) {
          packedIn = null;
          for (const [indexPath, { index }] of known) {
            if (!index.offsets.has(loose[1] + loose[2])) continue;
            packedIn = baseName(indexPath);
            onShortcut();
            throw Object.assign(new Error(`ENOENT: ${filePath}`), { code: "ENOENT" });
          }
        }
        return await fs.promises.readFile(filePath, readOptions);
      },
      async readdir(dirPath, readOptions) {
        if (packedIn && PACK_DIRECTORY_PATH.test(String(dirPath))) return [packedIn];
        return await fs.promises.readdir(dirPath, readOptions);
      }
    }
  };
}

function createGitObjectCache(options = {}) {
  const retainBytes = Number.isFinite(options.maxRetainedPackBytes) ? Math.max(0, options.maxRetainedPackBytes) : 0;
  const busyBytes = Number.isFinite(options.maxBusyPackBytes)
    ? Math.max(retainBytes, options.maxBusyPackBytes)
    : Math.max(2 * retainBytes, 16 * 1024 * 1024);
  const packSizes = new WeakMap();
  let current = newEpoch();
  let epochs = 0;
  let maintenance = null;
  let maintenanceRequested = false;
  const packChanges = { depth: 0, generation: 0, idle: Promise.resolve(), settle: null };

  function newEpoch() {
    return { cache: {}, inFlight: 0, known: new Map(), retained: [] };
  }

  function rotate() {
    current = newEpoch();
    epochs += 1;
  }

  async function refreshKnown(epoch, packMap) {
    for (const [key, entry] of [...packMap]) {
      const known = epoch.known.get(key);
      if (known && known.entry === entry) continue;
      let index;
      try {
        index = await settledValue(entry);
      } catch {
        index = null;
      }
      if (index === PENDING || packMap.get(key) !== entry) continue;
      if (!index || typeof index !== "object" || !(index.offsets instanceof Map)) {
        packMap.delete(key);
        epoch.known.delete(key);
        continue;
      }
      epoch.known.set(key, { entry, index });
    }
    for (const key of [...epoch.known.keys()]) if (!packMap.has(key)) epoch.known.delete(key);
  }

  async function loadedPacks(epoch) {
    const loaded = [];
    for (const { index } of epoch.known.values()) {
      const pack = index.pack;
      if (!pack) continue;
      if (typeof pack !== "object" && typeof pack !== "function") {
        loaded.push({ index, pack, bytes: Number.POSITIVE_INFINITY });
        continue;
      }
      if (!packSizes.has(pack)) {
        let value;
        try {
          value = await settledValue(pack);
        } catch {
          value = null;
        }
        if (value === PENDING) continue;
        packSizes.set(pack, value && typeof value.byteLength === "number" ? value.byteLength : Number.POSITIVE_INFINITY);
      }
      loaded.push({ index, pack, bytes: packSizes.get(pack) });
    }
    return loaded;
  }

  async function maintain() {
    const epoch = current;
    const packMap = packfileCacheOf(epoch.cache);
    if (!packMap) {
      if (Object.getOwnPropertySymbols(epoch.cache).length > 0 && epoch.inFlight === 0) rotate();
      return;
    }
    await refreshKnown(epoch, packMap);
    const loaded = await loadedPacks(epoch);
    if (epoch !== current) return;
    for (const { index } of epoch.known.values()) clearOffsetCache(index);
    const live = loaded.filter((entry) => entry.index.pack === entry.pack);
    if (epoch.inFlight > 0) {
      if (live.reduce((total, entry) => total + entry.bytes, 0) > busyBytes) rotate();
      return;
    }
    const byIndex = new Map(live.map((entry) => [entry.index, entry]));
    const previous = new Set(epoch.retained);
    const ordered = [
      ...live.filter((entry) => !previous.has(entry.index)),
      ...epoch.retained.map((index) => byIndex.get(index)).filter(Boolean)
    ];
    let total = 0;
    const keep = [];
    for (const entry of ordered) {
      if (total + entry.bytes <= retainBytes) {
        total += entry.bytes;
        keep.push(entry.index);
      } else {
        entry.index.pack = null;
        entry.index._checksumVerified = false;
      }
    }
    epoch.retained = keep;
  }

  function requestMaintenance() {
    maintenanceRequested = true;
    if (maintenance) return maintenance;
    maintenance = (async () => {
      while (maintenanceRequested) {
        maintenanceRequested = false;
        try {
          await maintain();
        } catch {
          rotate();
        }
      }
    })().finally(() => {
      maintenance = null;
      if (maintenanceRequested) requestMaintenance();
    });
    return maintenance;
  }

  return {
    async run(command, args, singleObject = false) {
      let packedFirst = singleObject && Boolean(args.fs && args.fs.promises);
      for (let attempt = 0; ; attempt += 1) {
        const generation = packChanges.generation;
        const epoch = current;
        epoch.inFlight += 1;
        let failure = null;
        let shortcut = false;
        try {
          return await command({
            ...args,
            ...(packedFirst ? { fs: packedFirstFs(args.fs, args.gitdir, epoch.known, () => { shortcut = true; }) } : {}),
            cache: epoch.cache
          });
        } catch (error) {
          failure = error;
          const overlapped = packChanges.depth > 0 || packChanges.generation !== generation;
          if (shortcut) packedFirst = false;
          else if (!overlapped || attempt >= PACK_CHANGE_RETRIES || (args && args.write)) throw error;
        } finally {
          epoch.inFlight -= 1;
          if (failure && failure.code !== "NotFoundError" && epoch === current) rotate();
          await requestMaintenance();
        }
        await packChanges.idle;
      }
    },
    beginPackChange() {
      if (packChanges.depth === 0) packChanges.idle = new Promise((resolve) => { packChanges.settle = resolve; });
      packChanges.depth += 1;
      packChanges.generation += 1;
      let ended = false;
      return () => {
        if (ended) return;
        ended = true;
        packChanges.depth -= 1;
        packChanges.generation += 1;
        if (packChanges.depth > 0) return;
        rotate();
        packChanges.settle();
      };
    },
    reset() {
      rotate();
    },
    forget(filePath) {
      const packMap = packfileCacheOf(current.cache);
      if (!packMap) return;
      const name = baseName(filePath).replace(/\.pack$/u, ".idx");
      for (const key of [...packMap.keys()]) {
        if (baseName(key) === name) {
          packMap.delete(key);
          current.known.delete(key);
        }
      }
    },
    stats() {
      const packMap = packfileCacheOf(current.cache);
      let retainedPacks = 0;
      let cachedObjects = 0;
      for (const { index } of current.known.values()) {
        if (index.pack) retainedPacks += 1;
        cachedObjects += Object.keys(index.offsetCache || {}).length;
      }
      return { epoch: epochs, indexes: packMap ? packMap.size : 0, retainedPacks, cachedObjects, inFlight: current.inFlight };
    }
  };
}

// Git objects are immutable by id, so a parsed value derived from one object
// can be shared by every reader. Values are frozen because they are shared, and
// the memo evicts least recently used values beyond maxWeight.
function createImmutableObjectMemo(options = {}) {
  const maxWeight = Number.isFinite(options.maxWeight) ? Math.max(0, options.maxWeight) : 0;
  const values = new Map();
  let weight = 0;
  let hits = 0;
  let misses = 0;

  function evict() {
    for (const [key, entry] of values) {
      if (weight <= maxWeight) return;
      values.delete(key);
      weight -= entry.weight;
    }
  }

  return {
    async get(key, load, weigh = () => 1) {
      const cached = values.get(key);
      if (cached) {
        hits += 1;
        values.delete(key);
        values.set(key, cached);
        return cached.value;
      }
      misses += 1;
      const value = deepFreeze(await load());
      const entryWeight = Math.max(1, weigh(value));
      if (entryWeight > maxWeight) return value;
      const previous = values.get(key);
      if (previous) weight -= previous.weight;
      values.set(key, { value, weight: entryWeight });
      weight += entryWeight;
      evict();
      return value;
    },
    clear() {
      values.clear();
      weight = 0;
    },
    stats() {
      return { values: values.size, weight, hits, misses };
    }
  };
}

function deepFreeze(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

function withGitObjectCaches(git, cacheForFs) {
  const wrapped = {};
  for (const key of Object.keys(git)) wrapped[key] = git[key];
  for (const command of CACHED_COMMANDS) {
    if (typeof git[command] !== "function") continue;
    wrapped[command] = (args) => {
      const objectCache = args && !args.cache && args.fs ? cacheForFs(args.fs) : null;
      return objectCache ? objectCache.run(git[command], args, SINGLE_OBJECT_COMMANDS.has(command)) : git[command](args);
    };
  }
  return wrapped;
}

module.exports = { createGitObjectCache, createImmutableObjectMemo, withGitObjectCaches, CACHED_COMMANDS };
