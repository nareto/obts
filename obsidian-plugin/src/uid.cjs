// UID assignment and `obsidian://obts` references (obts#80).
//
// Every rule here is a pure function over text or plain objects so the plugin,
// its tests and the documented grammar share one implementation and can be
// proven without an Obsidian vault. `docs/obts-references.md` is the
// human-readable contract; `crates/obts-bridge/src/canvas.rs` owns the canvas
// layout this module reproduces byte for byte.

const CROCKFORD_BASE32 = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const UID_PATTERN = /^[0-9A-HJKMNP-TV-Z]{26}$/u;
const UID_TIME_MAX_MS = 2 ** 48 - 1;
// Obsidian's frontmatter block: an opening delimiter line, the YAML body, and a
// closing delimiter line. CRLF files keep CRLF; a BOM is preserved in front.
const FRONTMATTER_DELIMITER = /^(?:---|\.\.\.)[ \t]*$/u;
const TOP_LEVEL_UID_KEY = /^uid[ \t]*:/mu;
const MAX_REFERENCE_NODES = 500;
const NODE_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/u;
const LINE_RANGE_PATTERN = /^(\d{1,7})(?:-(\d{1,7}))?$/u;
const UID_FILE_EXTENSIONS = [".md", ".canvas"];
const BOM = "\uFEFF";

class ObtsReferenceError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "ObtsReferenceError";
    this.code = code;
  }
}

/** A ULID: 48-bit millisecond timestamp plus 80 random bits, uppercase. */
function newUid(now = Date.now(), randomBytes = null) {
  const random = randomBytes || secureRandomBytes(10);
  if (!(random instanceof Uint8Array) || random.length !== 10) {
    throw new TypeError("newUid expects 10 random bytes");
  }
  const time = Number.isSafeInteger(now) ? Math.max(0, Math.min(UID_TIME_MAX_MS, now)) : 0;
  const bytes = new Uint8Array(16);
  let remaining = time;
  for (let index = 5; index >= 0; index -= 1) {
    bytes[index] = remaining % 256;
    remaining = Math.floor(remaining / 256);
  }
  bytes.set(random, 6);
  let uid = "";
  let accumulator = 0;
  // 130 bits = 2 padding zeros + 128 bits, exactly 26 base32 symbols.
  let bits = 2;
  for (const byte of bytes) {
    accumulator = (accumulator << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      uid += CROCKFORD_BASE32[(accumulator >>> bits) & 31];
      accumulator &= (1 << bits) - 1;
    }
  }
  return uid;
}

function secureRandomBytes(length) {
  const crypto = globalThis.crypto;
  if (!crypto || typeof crypto.getRandomValues !== "function") {
    throw new Error("This device provides no cryptographic random source, so obts cannot create a uid.");
  }
  return crypto.getRandomValues(new Uint8Array(length));
}

function isUid(value) {
  return typeof value === "string" && UID_PATTERN.test(value);
}

/** The uid a path can carry, or null for a file that never gets one. */
function uidFileKind(filePath) {
  if (typeof filePath !== "string") return null;
  const lower = filePath.toLowerCase();
  if (lower.endsWith(".md")) return "md";
  if (lower.endsWith(".canvas")) return "canvas";
  return null;
}

function frontmatterBlock(content) {
  if (typeof content !== "string") return null;
  const bom = content.startsWith(BOM) ? BOM : "";
  const text = content.slice(bom.length);
  const firstBreak = text.indexOf("\n");
  if (firstBreak === -1 || !FRONTMATTER_DELIMITER.test(stripCarriageReturn(text.slice(0, firstBreak)))) return null;
  const eol = text[firstBreak - 1] === "\r" ? "\r\n" : "\n";
  const openEnd = firstBreak + 1;
  let cursor = openEnd;
  while (cursor <= text.length) {
    const lineBreak = text.indexOf("\n", cursor);
    const lineEnd = lineBreak === -1 ? text.length : lineBreak;
    if (FRONTMATTER_DELIMITER.test(stripCarriageReturn(text.slice(cursor, lineEnd)))) {
      return { bom, eol, openEnd, closeStart: cursor, frontmatter: text.slice(openEnd, cursor), text };
    }
    if (lineBreak === -1) break;
    cursor = lineBreak + 1;
  }
  return null;
}

function stripCarriageReturn(line) {
  return line.endsWith("\r") ? line.slice(0, -1) : line;
}

/** The `uid` a markdown note stores in its frontmatter, or null. */
function markdownUid(content) {
  const block = frontmatterBlock(content);
  if (!block) return null;
  const match = /^uid[ \t]*:[ \t]*(.*)$/mu.exec(block.frontmatter);
  return match ? unquoteScalar(match[1]) : null;
}

/**
 * Adds `uid` to the note's existing frontmatter as a single inserted line, or
 * prepends a frontmatter block when there is none. Nothing else in the file is
 * rewritten: re-serializing the YAML would reorder and requote every note.
 * `replace` rewrites the value of a uid the note already carries.
 */
function withMarkdownUid(content, uid, options = {}) {
  if (!isUid(uid)) throw new ObtsReferenceError("invalid_uid", `"${uid}" is not a uid.`);
  if (typeof content !== "string") throw new TypeError("withMarkdownUid expects note text");
  const block = frontmatterBlock(content);
  if (!block) {
    const bom = content.startsWith(BOM) ? BOM : "";
    const eol = content.includes("\r\n") ? "\r\n" : "\n";
    return `${bom}---${eol}uid: ${uid}${eol}---${eol}${content.slice(bom.length)}`;
  }
  if (TOP_LEVEL_UID_KEY.test(block.frontmatter)) {
    if (!options.replace) return content;
    const frontmatter = block.frontmatter.replace(/^uid[ \t]*:.*$/mu, `uid: ${uid}`);
    return `${block.bom}${block.text.slice(0, block.openEnd)}${frontmatter}${block.text.slice(block.closeStart)}`;
  }
  return `${block.bom}${block.text.slice(0, block.openEnd)}uid: ${uid}${block.eol}${block.text.slice(block.openEnd)}`;
}

function canvasFrontmatter(content) {
  let document;
  try {
    document = JSON.parse(content);
  } catch {
    return null;
  }
  if (!document || typeof document !== "object" || Array.isArray(document)) return null;
  const metadata = document.metadata;
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return null;
  const frontmatter = metadata.frontmatter;
  if (!frontmatter || typeof frontmatter !== "object" || Array.isArray(frontmatter)) return null;
  return frontmatter;
}

/** The `uid` a canvas stores at `metadata.frontmatter.uid`, or null. */
function canvasUid(content) {
  const frontmatter = canvasFrontmatter(content);
  if (!frontmatter) return null;
  const value = frontmatter.uid;
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

/**
 * Adds `uid` to `metadata.frontmatter` and re-writes the canvas in Obsidian's
 * layout, which is the only layout the bridge stores (canvas.rs). A canvas that
 * already carries a uid is returned untouched unless `replace` is set.
 */
function withCanvasUid(content, uid, options = {}) {
  if (!isUid(uid)) throw new ObtsReferenceError("invalid_uid", `"${uid}" is not a uid.`);
  let document;
  try {
    document = JSON.parse(content);
  } catch {
    throw new ObtsReferenceError("invalid_canvas", "Canvas content is not valid JSON.");
  }
  if (!document || typeof document !== "object" || Array.isArray(document)) {
    throw new ObtsReferenceError("invalid_canvas", "Canvas content must be a JSON object.");
  }
  if (canvasUid(content) && !options.replace) return content;
  if (!document.metadata || typeof document.metadata !== "object" || Array.isArray(document.metadata)) {
    document.metadata = {};
  }
  const metadata = document.metadata;
  if (!metadata.frontmatter || typeof metadata.frontmatter !== "object" || Array.isArray(metadata.frontmatter)) {
    metadata.frontmatter = {};
  }
  metadata.frontmatter.uid = uid;
  return serializeCanvas(document);
}

/**
 * Obsidian's canvas layout, as `canvas.rs::serialize_canvas` writes it: objects
 * are tab-indented with sorted keys, arrays that hold an object or array put one
 * compact element per line, every other value stays inline, and there is no
 * trailing newline.
 */
function serializeCanvas(document) {
  const out = [];
  writeCanvasValue(out, document, 0);
  return out.join("");
}

function writeCanvasValue(out, value, depth) {
  const newline = (level) => {
    out.push("\n");
    for (let index = 0; index < level; index += 1) out.push("\t");
  };
  if (isPlainObject(value)) {
    const keys = Object.keys(value);
    if (keys.length === 0) {
      out.push("{}");
      return;
    }
    out.push("{");
    keys.sort(compareCodePoints);
    keys.forEach((key, index) => {
      if (index > 0) out.push(",");
      newline(depth + 1);
      out.push(compactJson(key), ":");
      writeCanvasValue(out, value[key], depth + 1);
    });
    newline(depth);
    out.push("}");
    return;
  }
  if (Array.isArray(value)) {
    if (!value.some((item) => item !== null && typeof item === "object")) {
      out.push(compactJson(value));
      return;
    }
    out.push("[");
    value.forEach((item, index) => {
      if (index > 0) out.push(",");
      newline(depth + 1);
      out.push(compactJson(item));
    });
    newline(depth);
    out.push("]");
    return;
  }
  out.push(compactJson(value));
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// JSON as serde_json writes it: no spaces, `\b \f \n \r \t` short escapes, other
// control characters as lowercase `\u00xx`, every other code point raw UTF-8.
// Keys sort by code point because serde_json's default map is a BTreeMap.
function compactJson(value) {
  if (value === null) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") return formatJsonNumber(value);
  if (typeof value === "string") return quoteJsonString(value);
  if (Array.isArray(value)) return `[${value.map(compactJson).join(",")}]`;
  if (isPlainObject(value)) {
    return `{${Object.keys(value).sort(compareCodePoints).map((key) => `${quoteJsonString(key)}:${compactJson(value[key])}`).join(",")}}`;
  }
  throw new TypeError(`Canvas content holds a value JSON cannot represent: ${String(value)}`);
}

function quoteJsonString(value) {
  let out = '"';
  for (const character of value) {
    const code = character.codePointAt(0);
    if (character === '"') out += '\\"';
    else if (character === "\\") out += "\\\\";
    else if (character === "\b") out += "\\b";
    else if (character === "\f") out += "\\f";
    else if (character === "\n") out += "\\n";
    else if (character === "\r") out += "\\r";
    else if (character === "\t") out += "\\t";
    else if (code < 0x20) out += `\\u${code.toString(16).padStart(4, "0")}`;
    else out += character;
  }
  return `${out}"`;
}

// JSON numbers as serde_json writes them: an integral value inside the exact
// integer range goes through itoa, everything else through ryu's shortest
// round-trip digits. Ryu prints plain decimal while the decimal point position
// `kk` stays in (-5, 16] and `<digit>.<rest>e<+/-><exp>` outside it, which is
// not JavaScript's own window (1e17 and 1e-6 print differently). A double wider
// than the exact integer range has no lexeme left to preserve, so it takes the
// same ryu form the bridge writes for the same double.
function formatJsonNumber(value) {
  if (!Number.isFinite(value)) throw new TypeError("Canvas content holds a non-finite number.");
  if (Object.is(value, -0)) return "-0.0";
  if (Number.isInteger(value) && Math.abs(value) < 2 ** 53) return String(value);
  const negative = value < 0;
  const text = String(Math.abs(value));
  const [mantissa, exponent] = text.split("e");
  const [integerPart, fractionPart = ""] = mantissa.split(".");
  const leadingStripped = (integerPart + fractionPart).replace(/^0+/u, "") || "0";
  const digits = leadingStripped.replace(/0+$/u, "") || "0";
  // Trailing zeros move the decimal point, so `kk` stays the same either way.
  const scale = (exponent === undefined ? 0 : Number(exponent)) - fractionPart.length + (leadingStripped.length - digits.length);
  const kk = digits.length + scale;
  let formatted;
  if (kk > -5 && kk <= 16) {
    if (kk <= 0) formatted = `0.${"0".repeat(-kk)}${digits}`;
    else if (kk >= digits.length) formatted = `${digits}${"0".repeat(kk - digits.length)}`;
    else formatted = `${digits.slice(0, kk)}.${digits.slice(kk)}`;
  } else {
    const fraction = digits.length > 1 ? `.${digits.slice(1)}` : "";
    const power = kk - 1;
    formatted = `${digits[0]}${fraction}e${power >= 0 ? "+" : ""}${power}`;
  }
  return negative ? `-${formatted}` : formatted;
}

function compareCodePoints(left, right) {
  const a = Array.from(left);
  const b = Array.from(right);
  for (let index = 0; index < Math.min(a.length, b.length); index += 1) {
    const diff = a[index].codePointAt(0) - b[index].codePointAt(0);
    if (diff !== 0) return diff;
  }
  return a.length - b.length;
}

function unquoteScalar(raw) {
  const value = (raw || "").trim();
  if (value.length >= 2 && (value[0] === '"' || value[0] === "'") && value.endsWith(value[0])) {
    return value.slice(1, -1);
  }
  return value;
}

/** The uid and creation time a file states about itself, whichever place it keeps them. */
function fileUidMetadata(content, kind) {
  if (kind === "canvas") {
    const frontmatter = canvasFrontmatter(content) || {};
    return { uid: textualFrontmatterValue(frontmatter.uid), created: textualFrontmatterValue(frontmatter.created) };
  }
  const block = frontmatterBlock(content);
  if (!block) return { uid: null, created: null };
  const field = (name) => {
    const match = new RegExp(`^${name}[ \\t]*:[ \\t]*(.*)$`, "mu").exec(block.frontmatter);
    return match ? unquoteScalar(match[1]) : null;
  };
  return { uid: field("uid"), created: field("created") };
}

function textualFrontmatterValue(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed || null;
}

/**
 * Builds the reference link. It names the file by `uid` when it has a
 * conformant one and by `path` otherwise, and carries at most one selection.
 */
function buildObtsReference(reference) {
  const params = [];
  const nodes = reference.nodes && reference.nodes.length > 0 ? reference.nodes : null;
  if (reference.lines && nodes) {
    throw new ObtsReferenceError("conflicting_selection", "A reference selects lines or canvas nodes, not both.");
  }
  if (isUid(reference.uid)) params.push(`uid=${encodeURIComponent(reference.uid)}`);
  else if (typeof reference.path === "string" && reference.path.trim()) params.push(`path=${encodeURIComponent(reference.path)}`);
  else throw new ObtsReferenceError("missing_target", "A reference needs a uid or a vault path.");
  if (reference.lines) {
    const { start, end } = reference.lines;
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end < start) {
      throw new ObtsReferenceError("invalid_lines", `"${start}-${end}" is not a line range.`);
    }
    params.push(`lines=${start}-${end}`);
  }
  if (nodes) {
    validateNodeIds(nodes);
    params.push(`nodes=${nodes.map((id) => encodeURIComponent(id)).join(",")}`);
  }
  if (typeof reference.vault === "string" && reference.vault.trim()) params.push(`vault=${encodeURIComponent(reference.vault)}`);
  return `obsidian://obts?${params.join("&")}`;
}

/** Parses a full `obsidian://obts?...` link. */
function parseObtsReference(link) {
  if (typeof link !== "string") throw new ObtsReferenceError("not_obts_reference", "A reference must be a string.");
  const match = /^obsidian:\/\/([^/?#]+)(?:[?#](.*))?$/iu.exec(link.trim());
  if (!match) throw new ObtsReferenceError("not_obts_reference", "Not an obsidian:// link.");
  if (match[1].toLowerCase() !== "obts") throw new ObtsReferenceError("not_obts_reference", `obsidian://${match[1]} is not an obts reference.`);
  const params = new Map();
  for (const pair of (match[2] || "").split("&")) {
    if (!pair) continue;
    const separator = pair.indexOf("=");
    const name = (separator === -1 ? pair : pair.slice(0, separator)).toLowerCase();
    const raw = separator === -1 ? "" : pair.slice(separator + 1);
    // A Map, not an object: `in` would also match inherited names such as
    // `constructor`, and report a duplicate instead of an unknown parameter.
    if (params.has(name)) throw new ObtsReferenceError("duplicate_parameter", `"${name}" appears twice in the reference.`);
    params.set(name, raw);
  }
  return parseObtsParams(Object.fromEntries(params), { decode: true });
}

/**
 * Validates the parameters Obsidian hands the protocol handler, which arrive
 * already percent-decoded. `decode` re-decodes raw query values for the link
 * parser above.
 */
function parseObtsParams(params, options = {}) {
  const known = new Set(["uid", "path", "lines", "nodes", "vault"]);
  const decode = (raw) => {
    if (!options.decode) return raw;
    try {
      return decodeURIComponent(raw);
    } catch {
      throw new ObtsReferenceError("invalid_encoding", "A reference parameter is not percent-encoded correctly.");
    }
  };
  for (const name of Object.keys(params)) {
    if (!known.has(name)) throw new ObtsReferenceError("unknown_parameter", `"${name}" is not a reference parameter.`);
  }
  const uid = typeof params.uid === "string" ? decode(params.uid).trim() : null;
  const path = typeof params.path === "string" ? decode(params.path).trim() : null;
  if (uid && path) throw new ObtsReferenceError("ambiguous_target", "A reference names either a uid or a path, not both.");
  if (!uid && !path) throw new ObtsReferenceError("missing_target", "A reference needs a uid or a path.");
  if (uid && !isUid(uid)) throw new ObtsReferenceError("invalid_uid", `"${uid}" is not a uid.`);
  const lines = typeof params.lines === "string" ? parseLineRange(decode(params.lines)) : null;
  const nodes = typeof params.nodes === "string" ? parseNodeIds(params.nodes, decode) : null;
  if (lines && nodes) throw new ObtsReferenceError("conflicting_selection", "A reference selects lines or canvas nodes, not both.");
  const vault = typeof params.vault === "string" ? decode(params.vault).trim() : null;
  if (vault === "") throw new ObtsReferenceError("invalid_vault", "A reference's vault name cannot be empty.");
  return { uid: uid || null, path: path || null, lines, nodes, vault };
}

function parseLineRange(raw) {
  const match = LINE_RANGE_PATTERN.exec(raw.trim());
  if (!match) throw new ObtsReferenceError("invalid_lines", `"${raw}" is not a line range.`);
  const start = Number(match[1]);
  const end = match[2] === undefined ? start : Number(match[2]);
  if (start < 1 || end < start) throw new ObtsReferenceError("invalid_lines", `"${raw}" is not a line range.`);
  return { start, end };
}

function parseNodeIds(raw, decode) {
  const ids = raw.replace(/%2c/giu, ",").split(",").map((id) => decode(id).trim()).filter(Boolean);
  validateNodeIds(ids);
  return ids;
}

function validateNodeIds(ids) {
  if (!Array.isArray(ids) || ids.length === 0) throw new ObtsReferenceError("invalid_nodes", "A node selection needs at least one node id.");
  if (ids.length > MAX_REFERENCE_NODES) throw new ObtsReferenceError("invalid_nodes", `A node selection holds at most ${MAX_REFERENCE_NODES} ids.`);
  for (const id of ids) {
    if (typeof id !== "string" || !NODE_ID_PATTERN.test(id)) throw new ObtsReferenceError("invalid_nodes", `"${id}" is not a canvas node id.`);
  }
}

/** 1-based inclusive line range for an editor selection, swapping an inverted one. */
function selectionLines(from, to) {
  if (!from || !to || !Number.isInteger(from.line) || !Number.isInteger(to.line)) return null;
  const start = Math.min(from.line, to.line) + 1;
  const end = Math.max(from.line, to.line) + 1;
  return { start, end };
}

/**
 * The ids of the canvas nodes the user selected. Obsidian exposes no public
 * canvas selection API, so this reads the internal `view.canvas.selection` and
 * returns null instead of guessing when that shape is not the expected
 * `Set<string>`. `tests/uid-format.test.ts` pins the shape.
 */
function readCanvasSelection(view) {
  const canvas = view && view.canvas;
  if (!canvas || typeof canvas !== "object") return null;
  const selection = canvas.selection;
  if (!(selection instanceof Set)) return null;
  const ids = [];
  for (const id of selection) {
    if (typeof id !== "string") return null;
    ids.push(id);
  }
  return ids;
}

/**
 * Splits entries that share a uid into the one that keeps it and the ones that
 * need a fresh uid: the earliest `created` frontmatter wins, then the lowest
 * modification time, then case-insensitive path order.
 */
function planDuplicateUids(entries) {
  const groups = new Map();
  for (const entry of entries || []) {
    if (!entry || typeof entry.path !== "string" || !isUid(entry.uid)) continue;
    if (!groups.has(entry.uid)) groups.set(entry.uid, []);
    groups.get(entry.uid).push(entry);
  }
  const keep = new Map();
  const reassign = [];
  for (const [uid, group] of groups) {
    const ordered = [...group].sort(compareDuplicateKeeper);
    keep.set(uid, ordered[0].path);
    for (const entry of ordered.slice(1)) reassign.push({ path: entry.path, uid });
  }
  return { keep, reassign };
}

function compareDuplicateKeeper(left, right) {
  // A file that states when it was created beats one that does not, whatever
  // their modification times say.
  const created = orderKey(left.created);
  const peerCreated = orderKey(right.created);
  if (created !== peerCreated) return created < peerCreated ? -1 : 1;
  const mtime = orderKey(left.mtime);
  const peerMtime = orderKey(right.mtime);
  if (mtime !== peerMtime) return mtime < peerMtime ? -1 : 1;
  const lowerDiff = left.path.toLowerCase().localeCompare(right.path.toLowerCase());
  if (lowerDiff !== 0) return lowerDiff;
  return left.path < right.path ? -1 : left.path > right.path ? 1 : 0;
}

function orderKey(field) {
  if (typeof field === "number" && Number.isFinite(field)) return field;
  if (typeof field === "string" && field) {
    const parsed = Date.parse(field);
    if (Number.isFinite(parsed)) return parsed;
  }
  return Number.POSITIVE_INFINITY;
}

/**
 * What the automatic uid pass does with one file event. The plugin supplies
 * what it knows and this decides, so the guard order is testable without a
 * vault: never touch a file the plugin is applying, then an already-addressed
 * file, then one whose editor buffer is ahead of the disk.
 */
function uidAssignmentDecision(input) {
  const kind = uidFileKind(input && input.path);
  if (!kind) return { action: "skip", reason: "not_a_uid_file" };
  if (input.isApplying) return { action: "skip", reason: "applying_server_state" };
  if (input.recentlyApplied) return { action: "skip", reason: "applied_this_session" };
  if (typeof input.diskContent !== "string") return { action: "skip", reason: "not_readable" };
  if (input.cachedUid) return { action: "skip", reason: "uid_present" };
  const present = kind === "md" ? markdownUid(input.diskContent) : canvasUid(input.diskContent);
  if (present) return { action: "skip", reason: "uid_present" };
  if (typeof input.editorValue === "string" && input.editorValue !== input.diskContent) {
    return { action: "defer", reason: "editor_buffer_ahead" };
  }
  return { action: "write", reason: "missing_uid" };
}

module.exports = {
  ObtsReferenceError,
  MAX_REFERENCE_NODES,
  UID_PATTERN,
  buildObtsReference,
  canvasUid,
  fileUidMetadata,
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
};
