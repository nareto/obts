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
// `12`, `12-18`, or the exact character range `12:5-12:80`.
const LINE_RANGE_PATTERN = /^(\d{1,7})(?::(\d{1,7}))?(?:-(\d{1,7})(?::(\d{1,7}))?)?$/u;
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

/**
 * The creation timestamp a frontmatter `created` carries, formatted the way the
 * bridge writes it: local time with its UTC offset, whole seconds.
 */
function frontmatterTimestamp(date = new Date()) {
  const pad = (value, length = 2) => String(Math.abs(value)).padStart(length, "0");
  const offset = -date.getTimezoneOffset();
  const sign = offset < 0 ? "-" : "+";
  const hours = Math.floor(Math.abs(offset) / 60);
  const minutes = Math.abs(offset) % 60;
  return `${pad(date.getFullYear(), 4)}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
    `T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}` +
    `${sign}${pad(hours)}:${pad(minutes)}`;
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
 * already carries a uid is returned untouched unless `replace` is set. `created`
 * adds `metadata.frontmatter.created` in the same write when it is absent, and
 * leaves an existing value untouched.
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
  if (typeof options.created === "string" && options.created && !Object.hasOwn(metadata.frontmatter, "created")) {
    metadata.frontmatter.created = options.created;
  }
  return serializeCanvas(document);
}

/**
 * One tag in the shape `metadata.frontmatter.tags` carries: surrounding
 * whitespace trimmed and a leading `#` dropped. Obsidian tags hold no spaces, so
 * a value that still holds whitespace names no tag (null), and neither does an
 * empty one. `/` nesting such as `space/work` is kept.
 */
function normalizeCanvasTag(value) {
  if (typeof value !== "string") return null;
  const tag = value.trim().replace(/^#+/u, "").trim();
  if (!tag || /\s/u.test(tag)) return null;
  return tag;
}

/**
 * Free text as a tag list: whitespace and commas separate tags because no tag
 * holds a space, each one is normalized, and duplicates are dropped
 * case-insensitively with the first spelling and the order kept.
 */
function parseCanvasTagInput(text) {
  if (typeof text !== "string") return [];
  return uniqueCanvasTags(text.split(/[\s,]+/u));
}

/** Normalized tags with duplicates removed case-insensitively, order kept. */
function uniqueCanvasTags(tags) {
  const seen = new Set();
  const unique = [];
  for (const value of Array.isArray(tags) ? tags : []) {
    const tag = normalizeCanvasTag(value);
    if (!tag) continue;
    const key = tag.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(tag);
  }
  return unique;
}

/**
 * The tags a canvas keeps at `metadata.frontmatter.tags`, read the way the
 * bridge reads canvas policy metadata: a string splits on commas and whitespace
 * and an array contributes its string items. Missing metadata or tags is an
 * empty list; content that is not a canvas JSON object is null.
 */
function canvasTags(content) {
  let document;
  try {
    document = JSON.parse(content);
  } catch {
    return null;
  }
  if (!isPlainObject(document)) return null;
  const metadata = isPlainObject(document.metadata) ? document.metadata : null;
  const frontmatter = metadata && isPlainObject(metadata.frontmatter) ? metadata.frontmatter : null;
  const raw = frontmatter ? frontmatter.tags : undefined;
  if (typeof raw === "string") return parseCanvasTagInput(raw);
  if (Array.isArray(raw)) return uniqueCanvasTags(raw);
  return [];
}

/**
 * Replaces `metadata.frontmatter.tags` with the normalized tag array (an empty
 * list included), creating `metadata` and `frontmatter` when missing, and
 * re-writes the canvas through the same `serializeCanvas` the uid writes use.
 * Every other field keeps its value: nodes, edges, other metadata keys and
 * `uid`. Content that is not a canvas JSON object is refused instead of
 * rewritten.
 */
function withCanvasTags(content, tags) {
  let document;
  try {
    document = JSON.parse(content);
  } catch {
    throw new ObtsReferenceError("invalid_canvas", "Canvas content is not valid JSON.");
  }
  if (!isPlainObject(document)) {
    throw new ObtsReferenceError("invalid_canvas", "Canvas content must be a JSON object.");
  }
  if (!isPlainObject(document.metadata)) document.metadata = {};
  if (!isPlainObject(document.metadata.frontmatter)) document.metadata.frontmatter = {};
  document.metadata.frontmatter.tags = uniqueCanvasTags(tags);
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
 * conformant one and by `path` otherwise, and carries one selection: lines, an
 * exact character range, canvas nodes, or a range inside one canvas text node.
 */
function buildObtsReference(reference) {
  const params = [];
  const nodes = reference.nodes && reference.nodes.length > 0 ? reference.nodes : null;
  if (reference.lines && nodes && distinctNodeCount(nodes) > 1) {
    throw new ObtsReferenceError("conflicting_selection", "A reference selects lines or canvas nodes, not both.");
  }
  if (isUid(reference.uid)) params.push(`uid=${encodeURIComponent(reference.uid)}`);
  else if (typeof reference.path === "string" && reference.path.trim()) params.push(`path=${encodeURIComponent(reference.path)}`);
  else throw new ObtsReferenceError("missing_target", "A reference needs a uid or a vault path.");
  if (reference.lines) params.push(`lines=${formatLineRange(reference.lines)}`);
  if (nodes) {
    validateNodeIds(nodes);
    params.push(`nodes=${nodes.map((id) => encodeURIComponent(id)).join(",")}`);
  }
  if (typeof reference.vault === "string" && reference.vault.trim()) params.push(`vault=${encodeURIComponent(reference.vault)}`);
  return `obsidian://obts?${params.join("&")}`;
}

/** The `lines=` value of a range, with its columns when it carries any. */
function formatLineRange(range) {
  const { start, end } = range;
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end < start) {
    throw new ObtsReferenceError("invalid_lines", `"${start}-${end}" is not a line range.`);
  }
  const startColumn = referenceColumn(range.startColumn);
  const endColumn = referenceColumn(range.endColumn);
  if ((startColumn === null) !== (endColumn === null)) {
    throw new ObtsReferenceError("invalid_lines", `"${start}:${range.startColumn}-${end}:${range.endColumn}" needs a column on both ends or on neither.`);
  }
  if (startColumn === null) return start === end ? `${start}` : `${start}-${end}`;
  if (startColumn < 1 || endColumn < 1 || (end === start && endColumn < startColumn)) {
    throw new ObtsReferenceError("invalid_lines", `"${start}:${startColumn}-${end}:${endColumn}" is not a forward character range.`);
  }
  return `${start}:${startColumn}-${end}:${endColumn}`;
}

/** A 1-based inclusive column, or null when the range carries none. */
function referenceColumn(value) {
  if (value === null || value === undefined) return null;
  if (!Number.isInteger(value) || value < 1) {
    throw new ObtsReferenceError("invalid_lines", `"${value}" is not a 1-based column.`);
  }
  return value;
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
  // `lines` with one node addresses that node's text; with several there is no
  // single text to address. A repeated id names the same node, so it counts
  // once, which is how the Bridge reads the same value.
  if (lines && nodes && distinctNodeCount(nodes) > 1) throw new ObtsReferenceError("conflicting_selection", "A reference selects lines or canvas nodes, not both.");
  const vault = typeof params.vault === "string" ? decode(params.vault).trim() : null;
  if (vault === "") throw new ObtsReferenceError("invalid_vault", "A reference's vault name cannot be empty.");
  return { uid: uid || null, path: path || null, lines, nodes, vault };
}

function parseLineRange(raw) {
  const match = LINE_RANGE_PATTERN.exec(raw.trim());
  if (!match) throw new ObtsReferenceError("invalid_lines", `"${raw}" is not a line range.`);
  const start = Number(match[1]);
  const end = match[3] === undefined ? start : Number(match[3]);
  const startColumn = match[2] === undefined ? null : Number(match[2]);
  const endColumn = match[4] === undefined ? null : Number(match[4]);
  // Both endpoints carry a column or neither does; `12:5-14` and `12-14:2` have
  // no meaning.
  if ((startColumn === null) !== (endColumn === null)) {
    throw new ObtsReferenceError("invalid_lines", `"${raw}" needs a column on both ends or on neither.`);
  }
  if (start < 1 || end < start) throw new ObtsReferenceError("invalid_lines", `"${raw}" is not a line range.`);
  if (startColumn !== null
    && (startColumn < 1 || endColumn < 1 || (end === start && endColumn < startColumn))) {
    throw new ObtsReferenceError("invalid_lines", `"${raw}" is not a forward character range.`);
  }
  return { start, end, startColumn, endColumn };
}

function parseNodeIds(raw, decode) {
  const ids = raw.replace(/%2c/giu, ",").split(",").map((id) => decode(id).trim()).filter(Boolean);
  validateNodeIds(ids);
  return ids;
}

/** How many different nodes a `nodes=` value names. */
function distinctNodeCount(ids) {
  return new Set(ids).size;
}

function validateNodeIds(ids) {
  if (!Array.isArray(ids) || ids.length === 0) throw new ObtsReferenceError("invalid_nodes", "A node selection needs at least one node id.");
  if (ids.length > MAX_REFERENCE_NODES) throw new ObtsReferenceError("invalid_nodes", `A node selection holds at most ${MAX_REFERENCE_NODES} ids.`);
  for (const id of ids) {
    if (typeof id !== "string" || !NODE_ID_PATTERN.test(id)) throw new ObtsReferenceError("invalid_nodes", `"${id}" is not a canvas node id.`);
  }
}

/**
 * How many editor lines a reference line number does not count.
 *
 * A reference line number is a file line: line 1 is the file's first line,
 * frontmatter included, which is the first line Obsidian's editor shows and the
 * first line of the `content` the Bridge returns. An editor line is therefore its
 * reference line, and both directions of that conversion read this one value, so
 * the agreement is settled here and nowhere else.
 */
function referenceLineOffset(editor) {
  return 0;
}

/** The 1-based reference line of a 0-based editor line. */
function referenceLineForEditorLine(editorLine, editor) {
  return editorLine + 1 - referenceLineOffset(editor);
}

/** The 0-based editor line of a 1-based reference line, clamped to the editor. */
function editorLineForReferenceLine(referenceLine, editor, lineCount) {
  const last = Number.isInteger(lineCount) && lineCount > 0 ? lineCount - 1 : 0;
  return Math.max(0, Math.min(referenceLine - 1 + referenceLineOffset(editor), last));
}

function editorLineText(editor, line) {
  const value = editor && typeof editor.getLine === "function" ? editor.getLine(line) : "";
  return typeof value === "string" ? value : "";
}

/** How many Unicode code points the first `offset` UTF-16 units of `line` hold. */
function codePointsBefore(line, offset) {
  if (typeof line !== "string") return 0;
  return Array.from(line.slice(0, Math.max(0, offset))).length;
}

/**
 * The UTF-16 offset in `line` of its 1-based code-point `column`. A column past
 * the end of the line clamps to one past its last character.
 */
function utf16OffsetForColumn(line, column) {
  if (typeof line !== "string") return 0;
  const characters = Array.from(line);
  const index = Math.max(0, Math.min(column, characters.length + 1) - 1);
  return characters.slice(0, index).join("").length;
}

/**
 * The reference range a text selection covers: whole lines when it starts at the
 * start of a line and ends at one, an exact character range otherwise. Columns
 * are 1-based code points and inclusive at both ends.
 */
function selectionReferenceRange(editor, from, to) {
  if (!from || !to || !Number.isInteger(from.line) || !Number.isInteger(to.line)) return null;
  const reversed = to.line < from.line || (to.line === from.line && to.ch < from.ch);
  const start = reversed ? to : from;
  const end = reversed ? from : to;
  // A selection that stops at the start of a later line does not include that
  // line; one that stops inside a line includes the character before that point.
  const endsAtLineStart = end.ch === 0 && end.line > start.line;
  const endEditorLine = endsAtLineStart ? end.line - 1 : end.line;
  const startLine = referenceLineForEditorLine(start.line, editor);
  const endLine = referenceLineForEditorLine(endEditorLine, editor);
  if (startLine < 1 || endLine < startLine) return null;
  const startText = editorLineText(editor, start.line);
  const endText = editorLineText(editor, endEditorLine);
  const coversWholeLines = start.ch === 0 && (endsAtLineStart || end.ch >= endText.length);
  if (coversWholeLines) return { start: startLine, end: endLine, startColumn: null, endColumn: null };
  const startColumn = codePointsBefore(startText, start.ch) + 1;
  const endColumn = codePointsBefore(endText, endsAtLineStart ? endText.length : end.ch);
  return {
    start: startLine,
    end: endLine,
    startColumn,
    // A range cannot end before it starts; on one line the start wins.
    endColumn: endLine === startLine ? Math.max(startColumn, endColumn) : endColumn
  };
}

/**
 * The editor positions of a reference range: 0-based lines and UTF-16 offsets.
 * Absent columns mean whole lines, which start at column 0 and end after the last
 * character. Null when the editor cannot express the range.
 */
function editorPositionsForRange(editor, range) {
  if (!editor || !range || !Number.isInteger(range.start) || !Number.isInteger(range.end)) return null;
  if (typeof editor.lineCount !== "function" || typeof editor.getLine !== "function") return null;
  const lineCount = editor.lineCount();
  if (!Number.isInteger(lineCount) || lineCount < 1) return null;
  const startLine = editorLineForReferenceLine(range.start, editor, lineCount);
  const endLine = editorLineForReferenceLine(range.end, editor, lineCount);
  const startText = editorLineText(editor, startLine);
  const endText = editorLineText(editor, endLine);
  const from = {
    line: startLine,
    ch: range.startColumn ? utf16OffsetForColumn(startText, range.startColumn) : 0
  };
  const to = {
    line: endLine,
    // An inclusive end column ends after its last character.
    ch: range.endColumn ? utf16OffsetForColumn(endText, range.endColumn + 1) : endText.length
  };
  return { from, to };
}

/**
 * The internal editor of a canvas text node, when the node shape has one. A
 * probed Obsidian keeps it at `child.editMode.editor` once the node is being
 * edited; the other spellings are kept as feature-detected fallbacks. Obsidian
 * exposes no public API for a node's editor, so an unexpected shape yields null.
 * `tests/uid-format.test.ts` pins the shape.
 */
function canvasNodeEditor(node) {
  if (!node || typeof node !== "object") return null;
  const child = node.child && typeof node.child === "object" ? node.child : null;
  const editMode = child && child.editMode && typeof child.editMode === "object" ? child.editMode : null;
  for (const candidate of [editMode && editMode.editor, node.editor, child && child.editor]) {
    if (candidate && typeof candidate === "object"
      && typeof candidate.getLine === "function" && typeof candidate.lineCount === "function") {
      return candidate;
    }
  }
  return null;
}

/** Whether the canvas is editing this node, or null when the shape is not recognised. */
function canvasNodeIsEditing(node) {
  if (!node || typeof node !== "object") return null;
  if (typeof node.isEditing === "boolean") return node.isEditing;
  if (typeof node.editing === "boolean") return node.editing;
  return null;
}

/**
 * The text range the user has selected inside a canvas text node they are
 * editing, as `{ node, range }`, or null. Like `readCanvasSelection` this reads
 * internal objects Obsidian does not publish and refuses to guess.
 */
function readCanvasTextSelection(view) {
  const canvas = view && view.canvas;
  if (!canvas || typeof canvas !== "object" || !(canvas.nodes instanceof Map)) return null;
  for (const [id, node] of canvas.nodes) {
    if (typeof id !== "string" || !node || node.type !== "text") continue;
    if (canvasNodeIsEditing(node) !== true) continue;
    const editor = canvasNodeEditor(node);
    if (!editor || typeof editor.getSelection !== "function" || typeof editor.getCursor !== "function") continue;
    if (!editor.getSelection()) continue;
    const range = selectionReferenceRange(editor, editor.getCursor("from"), editor.getCursor("to"));
    if (range) return { node: id, range };
  }
  return null;
}

/**
 * The ids of the canvas nodes the user selected. Obsidian exposes no public
 * canvas selection API, so this reads the internal `view.canvas.selection`,
 * which holds the node objects themselves (each with a string `id`); plain ids
 * are accepted too. It returns null instead of guessing when that shape is not
 * what it expects. `tests/uid-format.test.ts` pins the shape.
 */
function readCanvasSelection(view) {
  const canvas = view && view.canvas;
  if (!canvas || typeof canvas !== "object") return null;
  const selection = canvas.selection;
  if (!(selection instanceof Set)) return null;
  const ids = [];
  for (const entry of selection) {
    const id = typeof entry === "string" ? entry
      : entry && typeof entry === "object" ? entry.id : null;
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
  canvasNodeEditor,
  canvasNodeIsEditing,
  canvasTags,
  canvasUid,
  editorPositionsForRange,
  fileUidMetadata,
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
};
