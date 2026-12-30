// Plugin update from the configured obts server (OBTS-SEC-PLUGIN-001).

// The manifest comes last, so an interrupted update never announces a version whose code is missing.
const WRITE_ORDER = ["main.js", "styles.css", "manifest.json"];
// The downloaded code runs in Obsidian, so plain HTTP is accepted only for the device itself.
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/u;

function pluginDownloadBase(serverUrl) {
  let url = null;
  try {
    url = new URL(String(serverUrl).trim());
  } catch {
    // Refused below.
  }
  if (!url || !(url.protocol === "https:" || url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname))) {
    throw new Error("Plugin updates need an HTTPS server URL; plain HTTP is accepted only for localhost.");
  }
  return `${url.origin}${url.pathname.replace(/\/+$/u, "")}/plugin`;
}

/** Semantic version precedence of two SEMVER matches: positive when `left` is newer. */
function compareVersions(left, right) {
  for (let index = 1; index <= 3; index += 1) {
    const difference = Number(left[index]) - Number(right[index]);
    if (difference !== 0) return difference;
  }
  if (!left[4] || !right[4]) return (left[4] ? 0 : 1) - (right[4] ? 0 : 1);
  const leftParts = left[4].split(".");
  const rightParts = right[4].split(".");
  for (let index = 0; index < Math.min(leftParts.length, rightParts.length); index += 1) {
    const a = leftParts[index];
    const b = rightParts[index];
    if (a === b) continue;
    const aNumeric = /^\d+$/u.test(a);
    if (aNumeric !== /^\d+$/u.test(b)) return aNumeric ? -1 : 1;
    if (aNumeric) return Number(a) - Number(b);
    return a < b ? -1 : 1;
  }
  return leftParts.length - rightParts.length;
}

function parseManifest(bytes) {
  try {
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return null;
  }
}

/** The server's plugin when it is newer than the running one, else null. Writes nothing. */
async function fetchNewerPlugin({ id, runningVersion, serverUrl, request }) {
  const base = pluginDownloadBase(serverUrl);
  const download = async (name) => {
    const response = await request(`${base}/${name}`);
    if (!response.ok) throw new Error(`The server did not provide the plugin (HTTP ${response.status}).`);
    return await response.arrayBuffer();
  };

  const manifestBytes = await download("manifest.json");
  const manifest = parseManifest(manifestBytes);
  const offered = SEMVER.exec(String(manifest?.version));
  if (manifest?.id !== id || !offered) throw new Error("The server sent an invalid plugin manifest.");
  if (compareVersions(offered, SEMVER.exec(runningVersion)) <= 0) return null;
  return { version: manifest.version, manifestBytes, download };
}

/**
 * Writes the server's newer plugin into `directory` and returns its version. Returns null when there
 * is none, and false when `deferred` still says, after the download, that this is not the moment.
 */
async function installPluginUpdate({ adapter, directory, sha256, deferred, ...source }) {
  const newer = await fetchNewerPlugin(source);
  if (!newer) return null;
  const { download, manifestBytes } = newer;

  const sums = new TextDecoder().decode(await download("SHA256SUMS")).split("\n");
  const files = new Map([
    ["main.js", await download("main.js")],
    ["styles.css", await download("styles.css")],
    ["manifest.json", manifestBytes]
  ]);
  for (const [name, bytes] of files) {
    if (!sums.includes(`${sha256(bytes)}  ${name}`)) {
      throw new Error("The download does not match the server's checksums. Try again.");
    }
  }

  if (await deferred?.()) return false;

  const installed = new Map();
  for (const name of WRITE_ORDER) {
    const path = `${directory}/${name}`;
    if (await adapter.exists(path)) installed.set(path, await adapter.readBinary(path));
  }
  try {
    for (const name of WRITE_ORDER) await adapter.writeBinary(`${directory}/${name}`, files.get(name));
  } catch (error) {
    // The adapter does not replace a file atomically: put the installed version back.
    for (const [path, bytes] of installed) await adapter.writeBinary(path, bytes).catch(() => undefined);
    throw error;
  }
  return newer.version;
}

module.exports = { fetchNewerPlugin, installPluginUpdate };
