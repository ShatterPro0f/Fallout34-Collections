// Shared registry logic for the Fallout34-Collections repository.
//
// Source of truth for a listing is collections/<collection-id>/submission.json,
// collections/<collection-id>/collection.json, and collections/<collection-id>/tile.jpg.
// index.json and each collections/<collection-id>/detail.json are generated from
// those files by tools/generate.mjs and must never be hand-edited.
//
// The collection zip attached to a GitHub Release is also generated
// deterministically from collection.json + tile.jpg (renamed to
// gameart.jpg), so its SHA-256 can be recorded in the index before the
// release exists and verified byte-for-byte afterwards.

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

export const FORMAT_VERSION = 1;
export const REPO = 'ShatterPro0f/Fallout34-Collections';
export const MAX_MODS = 1000;
export const MAX_TILE_BYTES = 200 * 1024;
export const MAX_MANIFEST_BYTES = 2 * 1024 * 1024;
export const MAX_ZIP_BYTES = 4 * 1024 * 1024;

const COLLECTION_ID_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const VERSION_RE = /^[0-9]+\.[0-9]+\.[0-9]+(?:[-+][0-9A-Za-z.-]+)?$/;
const DATE_RE = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/;
const SHA256_RE = /^[a-f0-9]{64}$/;
const DOMAINS = new Set(['fallout3', 'newvegas', 'fallout4']);
const SOURCE_TYPES = new Set(['nexus', 'direct', 'browse', 'manual']);
const UPDATE_POLICIES = new Set(['exact', 'latest', 'prefer']);
const SHORTENER_HOSTS = new Set([
  'bit.ly', 'tinyurl.com', 't.co', 'goo.gl', 'ow.ly', 'is.gd', 'buff.ly',
  'rebrand.ly', 'shorturl.at', 'cutt.ly', 'rb.gy', 'tiny.cc', 's.id',
]);

// The REQUIRED mods of the Fallout 34 Prerequisites collection. A
// listed collection must not carry these (or the base mod): they are
// pinned to exact versions, and a second copy at a different version
// would confuse the system. Recommended and optional prerequisite
// mods are fine to include. Keyed "<domain>:<nexus mod id>".
export const PREREQUISITE_NEXUS_IDS = new Set([
  // Required Fallout 4 prerequisites.
  'fallout4:42147', 'fallout4:47327', 'fallout4:29447', 'fallout4:47359',
  'fallout4:64880', 'fallout4:84214', 'fallout4:27216', 'fallout4:48758',
  'fallout4:44798', 'fallout4:28822', 'fallout4:21497', 'fallout4:110081',
  'fallout4:35004',
  // Required Fallout 3 / New Vegas source mods.
  'newvegas:35794', 'newvegas:74295', 'fallout3:25911', 'fallout3:5573',
  'fallout3:8069',
]);

// Name phrases for the same set, so an external copy of a prerequisite
// cannot slip past the Nexus-id check. Matched against the normalised
// mod name and logical file name.
const PREREQUISITE_NAME_PHRASES = [
  'fallout 4 script extender', 'f4se', 'address library', 'buffout',
  'addictol', 'extended dialogue interface', 'fallui', 'high fps physics fix',
  'levelupmenuex', 'mod configuration menu', 'screen space reflections',
  'ssr fixes', 'workshop framework', 'interior lighting overhaul',
  'mesh improvement mod', 'atmos interior lighting', 'dc interiors',
  'street lights', 'fallout 34 prerequisites',
];

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function fail(errors, message) {
  errors.push(message);
}

function checkText(errors, label, value, { min = 1, max, required = true } = {}) {
  if (value === undefined || value === null || value === '') {
    if (required) fail(errors, `${label} is required`);
    return;
  }
  if (typeof value !== 'string') {
    fail(errors, `${label} must be a string`);
    return;
  }
  if (value.trim().length < min) fail(errors, `${label} is too short`);
  if (max !== undefined && value.length > max) {
    fail(errors, `${label} is longer than ${max} characters`);
  }
  if (/<\/?[a-z][^>]*>/i.test(value) || /javascript\s*:/i.test(value)
      || /data\s*:\s*text\/html/i.test(value)) {
    fail(errors, `${label} must be plain text, without markup or script`);
  }
}

function checkDate(errors, label, value) {
  if (typeof value !== 'string' || !DATE_RE.test(value)) {
    fail(errors, `${label} must be a YYYY-MM-DD date`);
    return;
  }
  const parsed = new Date(`${value}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime())
      || parsed.toISOString().slice(0, 10) !== value) {
    fail(errors, `${label} is not a real calendar date`);
  }
}

function normaliseName(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function checkHttpsUrl(errors, label, value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    fail(errors, `${label} is not a valid URL`);
    return null;
  }
  if (url.protocol !== 'https:') {
    fail(errors, `${label} must be an https link`);
    return null;
  }
  if (url.username || url.password) {
    fail(errors, `${label} must not contain credentials`);
  }
  const host = url.hostname.toLowerCase();
  if (host === 'localhost' || host.endsWith('.local')
      || /^[0-9.]+$/.test(host) || host.includes(':')) {
    fail(errors, `${label} must not point at a local or numeric address`);
  }
  if (SHORTENER_HOSTS.has(host)) {
    fail(errors, `${label} must not use a link shortener`);
  }
  return url;
}

export function validateSubmission(collectionId, submission) {
  const errors = [];
  if (!COLLECTION_ID_RE.test(collectionId) || collectionId.length > 80) {
    fail(errors, `collectionId "${collectionId}" must be lowercase words joined by hyphens`);
  }
  if (!isPlainObject(submission)) {
    return [`collections/${collectionId}/submission.json must contain a JSON object`];
  }
  const allowed = new Set([
    'collectionId', 'owner', 'version', 'summary', 'listedAt', 'updatedAt',
    'contentNotes',
  ]);
  for (const key of Object.keys(submission)) {
    if (!allowed.has(key)) {
      fail(errors, `submission.json has unknown field "${key}"`);
    }
  }
  if (submission.collectionId !== collectionId) {
    fail(errors, `submission.json collectionId must match its folder name "${collectionId}"`);
  }
  if (typeof submission.owner !== 'string'
      || !/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/.test(submission.owner)
      || submission.owner.includes('--')) {
    fail(errors, 'submission.json owner must be a GitHub username');
  }
  if (typeof submission.version !== 'string'
      || !VERSION_RE.test(submission.version)) {
    fail(errors, 'submission.json version must look like 1.0.0');
  }
  checkText(errors, 'submission.json summary', submission.summary, { max: 280 });
  checkDate(errors, 'submission.json listedAt', submission.listedAt);
  checkDate(errors, 'submission.json updatedAt', submission.updatedAt);
  if (typeof submission.listedAt === 'string'
      && typeof submission.updatedAt === 'string'
      && submission.updatedAt < submission.listedAt) {
    fail(errors, 'submission.json updatedAt must not be before listedAt');
  }
  if (submission.contentNotes !== undefined) {
    if (!Array.isArray(submission.contentNotes)
        || submission.contentNotes.length > 8) {
      fail(errors, 'submission.json contentNotes must be a list of at most 8 notes');
    } else {
      submission.contentNotes.forEach((note, index) => {
        checkText(errors, `contentNotes[${index}]`, note, { max: 120 });
      });
    }
  }
  return errors;
}

function validateMod(mod, index, errors) {
  const label = `mods[${index}]`;
  if (!isPlainObject(mod)) {
    fail(errors, `${label} must be an object`);
    return;
  }
  checkText(errors, `${label}.name`, mod.name, { max: 300 });
  checkText(errors, `${label}.logicalFileName`, mod.logicalFileName,
    { max: 300, required: false });
  checkText(errors, `${label}.author`, mod.author, { max: 120, required: false });
  checkText(errors, `${label}.version`, mod.version, { max: 60, required: false });
  if (mod.fileSize !== undefined
      && (!Number.isInteger(mod.fileSize) || mod.fileSize <= 0
        || mod.fileSize > 1099511627776)) {
    fail(errors, `${label}.fileSize must be a positive whole number of bytes`);
  }
  if (typeof mod.optional !== 'boolean') {
    fail(errors, `${label}.optional must be true or false`);
  }
  if (!Number.isInteger(mod.phase) || mod.phase < 0 || mod.phase > 20) {
    fail(errors, `${label}.phase must be a whole number from 0 to 20`);
  }
  if (!DOMAINS.has(mod.domainName)) {
    fail(errors, `${label}.domainName must be fallout3, newvegas, or fallout4`);
  }

  const names = [normaliseName(mod.name), normaliseName(mod.logicalFileName)];
  if (names.some((name) => name === 'fallout 34'
      || name.startsWith('fallout 34 base')
      || name.startsWith('fallout34 base'))) {
    fail(errors, `${label} looks like the Fallout 34 base mod, which a listed collection must not carry`);
  }
  let prerequisiteReported = false;
  for (const phrase of PREREQUISITE_NAME_PHRASES) {
    if (names.some((name) => name === phrase || name.startsWith(`${phrase} `))) {
      fail(errors, `${label} ("${mod.name}") is a required Fallout 34 prerequisite and must not be carried by a listed collection`);
      prerequisiteReported = true;
      break;
    }
  }

  const source = mod.source;
  if (!isPlainObject(source)) {
    fail(errors, `${label}.source must be an object`);
    return;
  }
  if (!SOURCE_TYPES.has(source.type)) {
    fail(errors, `${label}.source.type must be nexus, direct, browse, or manual`);
    return;
  }
  if (source.updatePolicy !== undefined
      && !UPDATE_POLICIES.has(source.updatePolicy)) {
    fail(errors, `${label}.source.updatePolicy must be exact, latest, or prefer`);
  }

  if (source.type === 'nexus') {
    if (!Number.isInteger(source.modId) || source.modId <= 0) {
      fail(errors, `${label}.source.modId must be a positive Nexus mod id`);
    } else if (!prerequisiteReported
        && PREREQUISITE_NEXUS_IDS.has(`${mod.domainName}:${source.modId}`)) {
      fail(errors, `${label} ("${mod.name}") is a required Fallout 34 prerequisite and must not be carried by a listed collection`);
    }
    if (source.fileId !== undefined
        && (!Number.isInteger(source.fileId) || source.fileId <= 0)) {
      fail(errors, `${label}.source.fileId must be a positive Nexus file id`);
    }
    if (source.updatePolicy === 'exact' && !source.fileId) {
      fail(errors, `${label} uses exact version policy but names no Nexus fileId`);
    }
    if (source.url !== undefined) {
      const url = checkHttpsUrl(errors, `${label}.source.url`, source.url);
      if (url) {
        const expectedPath = `/${mod.domainName}/mods/${source.modId}`;
        if (url.hostname.toLowerCase() !== 'www.nexusmods.com'
            || url.pathname !== expectedPath) {
          fail(errors, `${label}.source.url must be the Nexus page for ${mod.domainName} mod ${source.modId}`);
        }
        const fileId = url.searchParams.get('file_id');
        if (fileId !== null && source.fileId !== undefined
            && Number(fileId) !== source.fileId) {
          fail(errors, `${label}.source.url file_id does not match source.fileId`);
        }
      }
    }
    return;
  }

  // External sources: direct download, browse page, or manual instructions.
  if (source.type === 'direct' || source.type === 'browse') {
    if (typeof source.url !== 'string' || source.url === '') {
      fail(errors, `${label}.source.url is required for a ${source.type} source`);
    } else {
      checkHttpsUrl(errors, `${label}.source.url`, source.url);
    }
  } else if (source.url !== undefined && source.url !== '') {
    checkHttpsUrl(errors, `${label}.source.url`, source.url);
  }
  checkText(errors, `${label}.source.instructions`, source.instructions,
    { max: 2000, required: false });
}

export function validateManifest(manifest) {
  const errors = [];
  if (!isPlainObject(manifest)) {
    return ['collection.json must contain a JSON object'];
  }
  const info = manifest.info;
  if (!isPlainObject(info)) {
    fail(errors, 'collection.json info must be an object');
  } else {
    checkText(errors, 'info.name', info.name, { max: 120 });
    checkText(errors, 'info.author', info.author, { max: 120 });
    checkText(errors, 'info.description', info.description, { max: 8000 });
    checkText(errors, 'info.installInstructions', info.installInstructions,
      { max: 8000, required: false });
    if (info.authorUrl) {
      checkHttpsUrl(errors, 'info.authorUrl', info.authorUrl);
    }
    if (info.domainName !== undefined
        && !['fallout4', 'fallout34'].includes(info.domainName)) {
      fail(errors, 'info.domainName must be fallout4 or fallout34');
    }
    if (info.gameVersions !== undefined) {
      if (!Array.isArray(info.gameVersions) || info.gameVersions.length > 8) {
        fail(errors, 'info.gameVersions must be a list of at most 8 versions');
      } else {
        info.gameVersions.forEach((version, index) => {
          checkText(errors, `info.gameVersions[${index}]`, version, { max: 30 });
        });
      }
    }
  }

  if (!Array.isArray(manifest.mods) || manifest.mods.length === 0) {
    fail(errors, 'collection.json must list at least one mod');
  } else {
    if (manifest.mods.length > MAX_MODS) {
      fail(errors, `collection.json lists more than ${MAX_MODS} mods`);
    }
    const seen = new Set();
    manifest.mods.forEach((mod, index) => {
      validateMod(mod, index, errors);
      if (isPlainObject(mod) && isPlainObject(mod.source)) {
        const identity = mod.source.type === 'nexus'
          ? `${mod.domainName}:nexus:${mod.source.modId}:${mod.source.fileId || ''}`
          : `${mod.domainName}:${mod.source.type}:${mod.logicalFileName || mod.name}:${mod.source.url || ''}`;
        if (seen.has(identity)) {
          fail(errors, `mods[${index}] duplicates an earlier mod entry`);
        }
        seen.add(identity);
      }
    });
  }

  const stamped = manifest.fallout34?.registry?.collectionId;
  if (stamped !== undefined
      && (typeof stamped !== 'string' || !COLLECTION_ID_RE.test(stamped)
        || stamped.length > 80)) {
    fail(errors, 'fallout34.registry.collectionId must be lowercase words '
      + 'joined by hyphens');
  }

  for (const key of ['modRules', 'plugins']) {
    if (manifest[key] !== undefined && !Array.isArray(manifest[key])) {
      fail(errors, `collection.json ${key} must be a list`);
    }
  }
  return errors;
}

// Minimal JPEG dimension reader: walks segment headers to the first
// start-of-frame marker. Returns null for anything that is not a JPEG.
export function jpegDimensions(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 4
      || buffer[0] !== 0xff || buffer[1] !== 0xd8) {
    return null;
  }
  let offset = 2;
  while (offset + 4 <= buffer.length) {
    if (buffer[offset] !== 0xff) return null;
    const marker = buffer[offset + 1];
    if (marker === 0xd9 || marker === 0xda) return null;
    const length = buffer.readUInt16BE(offset + 2);
    if (length < 2 || offset + 2 + length > buffer.length) return null;
    const isStartOfFrame = marker >= 0xc0 && marker <= 0xcf
      && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isStartOfFrame && length >= 7) {
      return {
        height: buffer.readUInt16BE(offset + 5),
        width: buffer.readUInt16BE(offset + 7),
      };
    }
    offset += 2 + length;
  }
  return null;
}

export function validateTile(buffer) {
  const errors = [];
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    return ['tile.jpg is missing or empty'];
  }
  if (buffer.length > MAX_TILE_BYTES) {
    fail(errors, `tile.jpg is larger than ${MAX_TILE_BYTES} bytes`);
  }
  const dimensions = jpegDimensions(buffer);
  if (!dimensions) {
    fail(errors, 'tile.jpg is not a readable JPEG');
  } else if (dimensions.width !== 464 || dimensions.height !== 580) {
    fail(errors, `tile.jpg must be 464x580, got ${dimensions.width}x${dimensions.height}`);
  }
  return errors;
}

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c;
  }
  return table;
})();

function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

// Deterministic stored (uncompressed) zip: fixed entry order, fixed
// 1980-01-01 timestamps, no extra fields. The same inputs always produce
// the same bytes, so the recorded hash is stable.
export function buildCollectionZip(manifestBuffer, tileBuffer) {
  const entries = [
    { name: 'collection.json', data: manifestBuffer },
    { name: 'gameart.jpg', data: tileBuffer },
  ];
  const chunks = [];
  const central = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8');
    const crc = crc32(entry.data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8 file names
    local.writeUInt16LE(0, 8); // stored
    local.writeUInt16LE(0, 10); // time
    local.writeUInt16LE(0x21, 12); // date: 1980-01-01
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(entry.data.length, 18);
    local.writeUInt32LE(entry.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    chunks.push(local, name, entry.data);

    const header = Buffer.alloc(46);
    header.writeUInt32LE(0x02014b50, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(20, 6);
    header.writeUInt16LE(0x0800, 8);
    header.writeUInt16LE(0, 10);
    header.writeUInt16LE(0, 12);
    header.writeUInt16LE(0x21, 14);
    header.writeUInt32LE(crc, 16);
    header.writeUInt32LE(entry.data.length, 20);
    header.writeUInt32LE(entry.data.length, 24);
    header.writeUInt16LE(name.length, 28);
    header.writeUInt32LE(offset, 42);
    central.push(header, name);
    offset += local.length + name.length + entry.data.length;
  }
  const centralSize = central.reduce((sum, chunk) => sum + chunk.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...chunks, ...central, end]);
}

// Safe reader for a submitted collection zip. Rejects anything beyond
// collection.json and gameart.jpg, path traversal, nested folders,
// oversized entries, and compression methods other than stored/deflate.
export function readCollectionZip(buffer) {
  const errors = [];
  const files = new Map();
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    return { errors: ['zip file is empty'], files };
  }
  if (buffer.length > MAX_ZIP_BYTES) {
    return { errors: [`zip file is larger than ${MAX_ZIP_BYTES} bytes`], files };
  }
  // Find the end-of-central-directory record.
  let eocd = -1;
  for (let i = buffer.length - 22; i >= 0 && i >= buffer.length - 22 - 65536; i -= 1) {
    if (buffer.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) return { errors: ['zip file has no central directory'], files };
  const count = buffer.readUInt16LE(eocd + 10);
  let offset = buffer.readUInt32LE(eocd + 16);
  if (count > 8) {
    return { errors: ['collection zip must contain only collection.json and gameart.jpg'], files };
  }
  for (let n = 0; n < count; n += 1) {
    if (offset + 46 > buffer.length
        || buffer.readUInt32LE(offset) !== 0x02014b50) {
      errors.push('zip central directory is malformed');
      break;
    }
    const method = buffer.readUInt16LE(offset + 10);
    const compressedSize = buffer.readUInt32LE(offset + 20);
    const size = buffer.readUInt32LE(offset + 24);
    const nameLength = buffer.readUInt16LE(offset + 28);
    const extraLength = buffer.readUInt16LE(offset + 30);
    const commentLength = buffer.readUInt16LE(offset + 32);
    const localOffset = buffer.readUInt32LE(offset + 42);
    const name = buffer.toString('utf8', offset + 46, offset + 46 + nameLength);
    offset += 46 + nameLength + extraLength + commentLength;

    if (name !== 'collection.json' && name !== 'gameart.jpg') {
      errors.push(`collection zip contains unexpected entry "${name}"`);
      continue;
    }
    if (files.has(name)) {
      errors.push(`collection zip contains "${name}" twice`);
      continue;
    }
    if (size > MAX_MANIFEST_BYTES && name === 'collection.json') {
      errors.push('collection.json inside the zip is too large');
      continue;
    }
    if (size > MAX_TILE_BYTES && name === 'gameart.jpg') {
      errors.push('gameart.jpg inside the zip is too large');
      continue;
    }
    if (localOffset + 30 > buffer.length
        || buffer.readUInt32LE(localOffset) !== 0x04034b50) {
      errors.push(`zip entry "${name}" has a malformed local header`);
      continue;
    }
    const localNameLength = buffer.readUInt16LE(localOffset + 26);
    const localExtraLength = buffer.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLength + localExtraLength;
    const compressed = buffer.subarray(dataStart, dataStart + compressedSize);
    if (compressed.length !== compressedSize) {
      errors.push(`zip entry "${name}" is truncated`);
      continue;
    }
    let data;
    try {
      if (method === 0) data = Buffer.from(compressed);
      else if (method === 8) data = zlib.inflateRawSync(compressed);
      else {
        errors.push(`zip entry "${name}" uses unsupported compression method ${method}`);
        continue;
      }
    } catch {
      errors.push(`zip entry "${name}" does not decompress`);
      continue;
    }
    if (data.length !== size) {
      errors.push(`zip entry "${name}" size does not match its header`);
      continue;
    }
    files.set(name, data);
  }
  if (!files.has('collection.json')) {
    errors.push('collection zip has no collection.json');
  }
  if (!files.has('gameart.jpg')) {
    errors.push('collection zip has no gameart.jpg');
  }
  return { errors, files };
}

export function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

export function releaseTag(collectionId, version) {
  return `${collectionId}-v${version}`;
}

export function releaseAssetName(collectionId, version) {
  return `${collectionId}-${version}.zip`;
}

export function downloadUrl(collectionId, version) {
  return `https://github.com/${REPO}/releases/download/`
    + `${releaseTag(collectionId, version)}/${releaseAssetName(collectionId, version)}`;
}

function canonicalJson(value) {
  return `${JSON.stringify(value, null, 2)}\n`;
}

function readJsonFile(filePath, errors, label) {
  let text;
  try {
    text = fs.readFileSync(filePath, 'utf8');
  } catch {
    errors.push(`${label} is missing`);
    return null;
  }
  try {
    return JSON.parse(text);
  } catch (error) {
    errors.push(`${label} is not valid JSON: ${error.message}`);
    return null;
  }
}

// Per-mod archive sizes stamped by the extension at export
// (fileSize bytes). Totals are floors when some are unknown:
// modsSizeKnownCount < modCount means display as "\u2265 total".
function modsSize(manifest) {
  let total = 0; let known = 0;
  for (const mod of manifest.mods) {
    if (Number.isInteger(mod.fileSize) && mod.fileSize > 0) {
      total += mod.fileSize; known += 1;
    }
  }
  return { modsSizeBytes: total, modsSizeKnownCount: known };
}
function buildDetail(collectionId, submission, manifest, download) {
  const mods = manifest.mods.map((mod) => {
    const entry = {
      name: mod.name,
      optional: mod.optional,
      phase: mod.phase,
      domainName: mod.domainName,
      source: mod.source,
    };
    if (mod.author) entry.author = mod.author;
    if (mod.version) entry.version = mod.version;
    if (mod.logicalFileName) entry.logicalFileName = mod.logicalFileName;
    if (mod.fileSize) entry.fileSize = mod.fileSize;
    // Keep a stable, readable key order in generated files.
    return {
      name: entry.name,
      ...(entry.author ? { author: entry.author } : {}),
      ...(entry.version ? { version: entry.version } : {}),
      optional: entry.optional,
      phase: entry.phase,
      domainName: entry.domainName,
      ...(entry.logicalFileName
        ? { logicalFileName: entry.logicalFileName } : {}),
      ...(entry.fileSize ? { fileSize: entry.fileSize } : {}),
      source: entry.source,
    };
  });
  const detail = {
    formatVersion: FORMAT_VERSION,
    collectionId,
    name: manifest.info.name,
    author: manifest.info.author,
    owner: submission.owner,
    summary: submission.summary,
    description: manifest.info.description,
    version: submission.version,
    listedAt: submission.listedAt,
    updatedAt: submission.updatedAt,
    modCount: mods.length,
    requiredCount: mods.filter((mod) => !mod.optional).length,
    recommendedCount: mods.filter((mod) => mod.optional).length,
    ...modsSize(manifest),
    tile: `collections/${collectionId}/tile.jpg`,
    download,
    mods,
  };
  if (manifest.info.installInstructions) {
    detail.installInstructions = manifest.info.installInstructions;
  }
  if (manifest.info.gameVersions) {
    detail.gameVersions = manifest.info.gameVersions;
  }
  if (submission.contentNotes && submission.contentNotes.length > 0) {
    detail.contentNotes = submission.contentNotes;
  }
  if (Array.isArray(manifest.plugins) && manifest.plugins.length > 0) {
    detail.plugins = manifest.plugins;
  }
  return detail;
}

function buildIndexEntry(collectionId, submission, manifest, download) {
  const entry = {
    collectionId,
    name: manifest.info.name,
    author: manifest.info.author,
    owner: submission.owner,
    summary: submission.summary,
    version: submission.version,
    listedAt: submission.listedAt,
    updatedAt: submission.updatedAt,
    modCount: manifest.mods.length,
    requiredCount: manifest.mods.filter((mod) => !mod.optional).length,
    recommendedCount: manifest.mods.filter((mod) => mod.optional).length,
    sizeBytes: download.sizeBytes,
    ...modsSize(manifest),
    tile: `collections/${collectionId}/tile.jpg`,
    detail: `collections/${collectionId}/detail.json`,
    download,
  };
  if (submission.contentNotes && submission.contentNotes.length > 0) {
    entry.contentNotes = submission.contentNotes;
  }
  return entry;
}

// Loads every listing under collections/, validates the source files, and
// computes the generated index, detail files, and release zips. Returns
// { errors, index, details: Map<collectionId, object>, zips: Map<collectionId, Buffer> }.
export function loadRegistry(root) {
  const errors = [];
  const details = new Map();
  const zips = new Map();
  const entries = [];
  const collectionsDir = path.join(root, 'collections');
  let collectionIds = [];
  if (fs.existsSync(collectionsDir)) {
    collectionIds = fs.readdirSync(collectionsDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
  }

  for (const collectionId of collectionIds) {
    const dir = path.join(collectionsDir, collectionId);
    const allowedFiles = new Set([
      'submission.json', 'collection.json', 'tile.jpg', 'detail.json',
    ]);
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile() || !allowedFiles.has(entry.name)) {
        errors.push(
          `collections/${collectionId}/${entry.name} is not allowed; a listing `
          + 'folder holds only submission.json, collection.json, tile.jpg, '
          + 'and the generated detail.json',
        );
      }
    }

    const submission = readJsonFile(
      path.join(dir, 'submission.json'), errors,
      `collections/${collectionId}/submission.json`,
    );
    const manifestPath = path.join(dir, 'collection.json');
    let manifestBuffer = null;
    let manifest = null;
    try {
      manifestBuffer = fs.readFileSync(manifestPath);
      if (manifestBuffer.length > MAX_MANIFEST_BYTES) {
        errors.push(`collections/${collectionId}/collection.json is too large`);
      }
      manifest = JSON.parse(manifestBuffer.toString('utf8'));
    } catch (error) {
      errors.push(
        `collections/${collectionId}/collection.json is missing or not valid JSON: ${error.message}`,
      );
    }
    let tileBuffer = null;
    try {
      tileBuffer = fs.readFileSync(path.join(dir, 'tile.jpg'));
    } catch {
      errors.push(`collections/${collectionId}/tile.jpg is missing`);
    }

    const before = errors.length;
    if (submission) {
      for (const error of validateSubmission(collectionId, submission)) {
        errors.push(`collections/${collectionId}: ${error}`);
      }
    }
    if (manifest) {
      for (const error of validateManifest(manifest)) {
        errors.push(`collections/${collectionId}: ${error}`);
      }
    }
    if (tileBuffer) {
      for (const error of validateTile(tileBuffer)) {
        errors.push(`collections/${collectionId}: ${error}`);
      }
    }
    if (errors.length !== before || !submission || !manifest || !tileBuffer) {
      continue;
    }

    const zip = buildCollectionZip(manifestBuffer, tileBuffer);
    const download = {
      url: downloadUrl(collectionId, submission.version),
      sha256: sha256(zip),
      sizeBytes: zip.length,
    };
    zips.set(collectionId, zip);
    details.set(collectionId, buildDetail(collectionId, submission, manifest, download));
    entries.push(buildIndexEntry(collectionId, submission, manifest, download));
  }

  entries.sort((a, b) => a.collectionId.localeCompare(b.collectionId));
  return {
    errors,
    index: { formatVersion: FORMAT_VERSION, collections: entries },
    details,
    zips,
  };
}

function compareGeneratedFile(root, relativePath, expected, errors) {
  const filePath = path.join(root, relativePath);
  let actual;
  try {
    actual = fs.readFileSync(filePath, 'utf8');
  } catch {
    errors.push(`${relativePath} is missing; run: node tools/generate.mjs`);
    return;
  }
  if (actual !== canonicalJson(expected)) {
    errors.push(
      `${relativePath} does not match the generated output; `
      + 'do not hand-edit it, run: node tools/generate.mjs',
    );
  }
}

// Full validation: source files plus generated files byte-for-byte.
export function validateRegistry(root) {
  const { errors, index, details } = loadRegistry(root);
  if (errors.length === 0) {
    compareGeneratedFile(root, 'index.json', index, errors);
    for (const [collectionId, detail] of details) {
      compareGeneratedFile(
        root, `collections/${collectionId}/detail.json`, detail, errors,
      );
    }
    // A detail file without a listing, or an index entry without a
    // folder, is caught by the byte comparison above; also reject stray
    // generated files for collectionIds that no longer exist.
    const collectionsDir = path.join(root, 'collections');
    if (fs.existsSync(collectionsDir)) {
      for (const entry of fs.readdirSync(collectionsDir, { withFileTypes: true })) {
        if (entry.isDirectory() && !details.has(entry.name)
            && fs.existsSync(path.join(collectionsDir, entry.name, 'detail.json'))) {
          errors.push(
            `collections/${entry.name}/detail.json exists but the listing `
            + 'did not validate',
          );
        }
      }
    }
  }
  return { errors, index, details };
}

export function writeGenerated(root) {
  const { errors, index, details, zips } = loadRegistry(root);
  if (errors.length > 0) return { errors, index, details, zips };
  fs.writeFileSync(path.join(root, 'index.json'), canonicalJson(index));
  for (const [collectionId, detail] of details) {
    fs.writeFileSync(
      path.join(root, 'collections', collectionId, 'detail.json'),
      canonicalJson(detail),
    );
  }
  return { errors, index, details, zips };
}

export { canonicalJson, SHA256_RE };
