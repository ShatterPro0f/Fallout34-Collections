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
export const MAX_URL_LENGTH = 2048;
export const MAX_PLUGINS = 2000;
export const MAX_MOD_RULES = 5000;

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
// cannot slip past the Nexus-id check. Matched as substrings of the
// compacted mod name and logical file name (lowercase, every
// non-alphanumeric character stripped), so "The Fallout-4 Script
// Extender!", "Fallout4ScriptExtender" and "x_F4SE_x" all match.
// Contains-matching is deliberately broad: a patch named after a
// prerequisite it patches is refused too, and a maintainer can list
// it by hand if it is genuinely a different mod.
const PREREQUISITE_NAME_PHRASES = [
  'fallout4scriptextender', 'f4se', 'addresslibrary', 'buffout',
  'addictol', 'extendeddialogueinterface', 'fallui', 'highfpsphysicsfix',
  'levelupmenuex', 'modconfigurationmenu', 'screenspacereflections',
  'ssrfixes', 'workshopframework', 'interiorlightingoverhaul',
  'meshimprovementmod', 'atmosinteriorlighting', 'dcinteriors',
  'streetlights', 'fallout34prerequisites',
];

// Every required-prerequisite Nexus id, whatever domain it belongs
// to. Used when an identity is extracted from a URL: the domain in
// the URL is the real download identity, independent of whatever
// domainName the manifest claims for the entry.
const PREREQUISITE_NEXUS_ID_NUMBERS = new Set(
  [...PREREQUISITE_NEXUS_IDS].map((key) => Number(key.split(':')[1])),
);

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function fail(errors, message) {
  errors.push(message);
}

// Control characters are never legitimate in listing text. Long
// fields (description, instructions) may carry newlines and tabs;
// single-line fields (names, authors, summaries) may not carry any
// line break, so they cannot smuggle extra lines into a release
// body, a commit title, a workflow output, or a comment. Bidi
// override/isolate controls and the BOM are refused everywhere:
// they let text render as something other than what was checked.
const BIDI_OR_BOM_RE = /[\u202a-\u202e\u2066-\u2069\ufeff]/;
const CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

function checkText(errors, label, value, {
  min = 1, max, required = true, singleLine = false,
} = {}) {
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
  if (CONTROL_RE.test(value) || BIDI_OR_BOM_RE.test(value)) {
    fail(errors, `${label} must not contain control characters`);
  }
  if (singleLine && /[\r\n]/.test(value)) {
    fail(errors, `${label} must be a single line, without line breaks`);
  }
}

// Unknown fields are refused, not ignored: a field the checker does
// not know is a field no consumer has agreed to interpret, and
// smuggled identity fields (a modId on an external source, say)
// must not ride along unchecked.
function checkAllowlist(errors, label, object, allowed) {
  for (const key of Object.keys(object)) {
    if (!allowed.has(key)) {
      fail(errors, `${label} has unknown field "${key}"`);
    }
  }
}

// Collapse a value to one safe line for workflow outputs, commit
// titles, and other line-oriented sinks. Defence in depth: the
// validators already refuse line breaks in these fields.
export function singleLine(value) {
  return String(value ?? '')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// Escape creator-controlled text before interpolating it into a
// GitHub markdown body (release notes, bot comments), so a name or
// summary cannot inject headings, links, images, or @mentions.
export function escapeMarkdown(value) {
  return String(value ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/([\\`*_{}[\]()#+\-.!|<>~])/g, '\\$1')
    .replace(/@/g, '@\u200b');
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

// Compact a name for prerequisite/base matching: lowercase and
// strip every non-alphanumeric character, so punctuation, spacing,
// and separators cannot disguise a known name.
function compactName(value) {
  return String(value || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
}

function checkHttpsUrl(errors, label, value) {
  if (typeof value !== 'string' || value.length > MAX_URL_LENGTH) {
    fail(errors, `${label} must be a URL of at most ${MAX_URL_LENGTH} characters`);
    return null;
  }
  if (CONTROL_RE.test(value) || /[\r\n\s]/.test(value)) {
    fail(errors, `${label} must not contain whitespace or control characters`);
    return null;
  }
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
  if (url.port && url.port !== '443') {
    fail(errors, `${label} must not use a non-standard port`);
  }
  const host = url.hostname.toLowerCase();
  if (host === 'localhost' || host.endsWith('.local')
      || host.endsWith('.') || !host.includes('.')
      || /^[0-9.]+$/.test(host) || host.includes(':')) {
    fail(errors, `${label} must not point at a local or numeric address`);
  }
  if (SHORTENER_HOSTS.has(host)) {
    fail(errors, `${label} must not use a link shortener`);
  }
  return url;
}

// Extract a Nexus mod identity from a URL, whatever source type
// carries it. An external (direct/browse/manual) entry pointing at
// a Nexus mod page is that mod, and must face the same prerequisite
// check as a nexus source. The domain in the URL is authoritative;
// the manifest's claimed domainName is not consulted.
export function nexusIdentityFromUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  const host = url.hostname.toLowerCase();
  if (host !== 'nexusmods.com' && host !== 'www.nexusmods.com') return null;
  const match = /^\/(fallout3|newvegas|falloutnv|fallout4)\/mods\/([0-9]+)(?:\/|$)/i
    .exec(url.pathname);
  if (!match) return null;
  const domainName = match[1].toLowerCase() === 'falloutnv'
    ? 'newvegas' : match[1].toLowerCase();
  return { domainName, modId: Number(match[2]) };
}

function isPrerequisiteIdentity(domainName, modId) {
  return PREREQUISITE_NEXUS_IDS.has(`${domainName}:${modId}`);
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
  checkText(errors, 'submission.json summary', submission.summary,
    { max: 280, singleLine: true });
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
        checkText(errors, `contentNotes[${index}]`, note,
          { max: 120, singleLine: true });
      });
    }
  }
  return errors;
}

const MOD_FIELDS = new Set([
  'name', 'logicalFileName', 'version', 'author', 'fileSize',
  'optional', 'domainName', 'phase', 'instructions', 'source',
]);
const NEXUS_SOURCE_FIELDS = new Set([
  'type', 'url', 'modId', 'fileId', 'updatePolicy',
]);
const EXTERNAL_SOURCE_FIELDS = new Set([
  'type', 'url', 'instructions', 'updatePolicy',
]);

// The base mod and the Prerequisites collection, under any spelling
// that compacts to the same letters.
function looksLikeBaseMod(compact) {
  return compact === 'fallout34'
    || compact === 'fallout34esm' || compact === 'fallout34esp'
    || compact === 'fallout34esl'
    || compact.includes('fallout34base')
    || compact.includes('fallout34prerequisites');
}

function validateMod(mod, index, errors) {
  const label = `mods[${index}]`;
  if (!isPlainObject(mod)) {
    fail(errors, `${label} must be an object`);
    return;
  }
  checkAllowlist(errors, label, mod, MOD_FIELDS);
  checkText(errors, `${label}.name`, mod.name,
    { max: 300, singleLine: true });
  checkText(errors, `${label}.logicalFileName`, mod.logicalFileName,
    { max: 300, required: false, singleLine: true });
  checkText(errors, `${label}.author`, mod.author,
    { max: 120, required: false, singleLine: true });
  checkText(errors, `${label}.version`, mod.version,
    { max: 60, required: false, singleLine: true });
  checkText(errors, `${label}.instructions`, mod.instructions,
    { max: 2000, required: false });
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

  const names = [compactName(mod.name), compactName(mod.logicalFileName)];
  if (names.some(looksLikeBaseMod)) {
    fail(errors, `${label} looks like the Fallout 34 base mod, which a listed collection must not carry`);
  }
  let prerequisiteReported = false;
  const reportPrerequisite = () => {
    if (prerequisiteReported) return;
    prerequisiteReported = true;
    fail(errors, `${label} ("${singleLine(mod.name)}") is a required Fallout 34 prerequisite and must not be carried by a listed collection`);
  };
  for (const phrase of PREREQUISITE_NAME_PHRASES) {
    if (names.some((name) => name.includes(phrase))) {
      reportPrerequisite();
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
  checkAllowlist(errors, `${label}.source`, source,
    source.type === 'nexus' ? NEXUS_SOURCE_FIELDS : EXTERNAL_SOURCE_FIELDS);
  if (source.updatePolicy !== undefined
      && !UPDATE_POLICIES.has(source.updatePolicy)) {
    fail(errors, `${label}.source.updatePolicy must be exact, latest, or prefer`);
  }

  if (source.type === 'nexus') {
    if (!Number.isInteger(source.modId) || source.modId <= 0) {
      fail(errors, `${label}.source.modId must be a positive Nexus mod id`);
    } else if (isPrerequisiteIdentity(mod.domainName, source.modId)) {
      reportPrerequisite();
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
        if ((url.hostname.toLowerCase() !== 'www.nexusmods.com'
            && url.hostname.toLowerCase() !== 'nexusmods.com')
            || url.pathname !== expectedPath) {
          fail(errors, `${label}.source.url must be the Nexus page for ${mod.domainName} mod ${source.modId}`);
        }
        if (url.hash) {
          fail(errors, `${label}.source.url must not carry a fragment`);
        }
        for (const key of url.searchParams.keys()) {
          if (key !== 'tab' && key !== 'file_id') {
            fail(errors, `${label}.source.url has unknown query parameter "${key}"`);
          }
        }
        const tabs = url.searchParams.getAll('tab');
        if (tabs.length > 1 || (tabs.length === 1 && tabs[0] !== 'files')) {
          fail(errors, `${label}.source.url tab must be "files"`);
        }
        // file_id in the URL and source.fileId are two statements of
        // the same pin; when the URL carries one it must be a plain
        // number and agree with source.fileId exactly (a file_id
        // with no source.fileId is a disagreement, not a pin).
        const fileIds = url.searchParams.getAll('file_id');
        if (fileIds.length > 1) {
          fail(errors, `${label}.source.url repeats file_id`);
        } else if (fileIds.length === 1
            && (!/^[0-9]+$/.test(fileIds[0])
              || Number(fileIds[0]) !== source.fileId)) {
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
  // An external entry that points at a Nexus mod page is that mod:
  // extract the identity from the URL itself (its domain, not the
  // claimed domainName) and apply the prerequisite check to it. The
  // id is also checked against every prerequisite id regardless of
  // domain, so relabelling the domain cannot launder a copy.
  const identity = typeof source.url === 'string'
    ? nexusIdentityFromUrl(source.url) : null;
  if (identity && (isPrerequisiteIdentity(identity.domainName, identity.modId)
      || PREREQUISITE_NEXUS_ID_NUMBERS.has(identity.modId))) {
    reportPrerequisite();
  }
  checkText(errors, `${label}.source.instructions`, source.instructions,
    { max: 2000, required: false });
}

const MANIFEST_FIELDS = new Set([
  'info', 'mods', 'modRules', 'plugins', 'pluginRules',
  'collectionConfig', 'fallout34',
]);
const INFO_FIELDS = new Set([
  'author', 'authorUrl', 'name', 'description',
  'installInstructions', 'domainName', 'gameVersions',
]);
const FALLOUT34_FIELDS = new Set([
  'version', 'runtimeKey', 'registry', 'summary', 'plugins',
  'wizard', 'optionalComponents',
]);
const WIZARD_BOOLEAN_FIELDS = [
  'excludeBaseAndPrerequisites', 'excludeOptionalPrerequisites',
  'excludeDisabled', 'excludeOtherCollections', 'includeFallout3',
  'includeNewVegas', 'includeFallout4', 'recommendedDefault',
  'exactVersionsOnly', 'carryLoadOrder', 'carryModRules',
];
const WIZARD_FIELDS = new Set([
  ...WIZARD_BOOLEAN_FIELDS,
  'instructionsTemplate', 'art', 'customInstructions',
]);
const REF_GAME_IDS = new Set([
  'fallout3', 'newvegas', 'falloutnv', 'fallout4', 'fallout34',
]);

// Plugin entries are load-order file names. A name is a bare file
// name with a plugin extension — never a path.
function validatePlugins(errors, label, value) {
  if (value === undefined) return;
  if (!Array.isArray(value) || value.length > MAX_PLUGINS) {
    fail(errors, `${label} must be a list of at most ${MAX_PLUGINS} plugins`);
    return;
  }
  value.forEach((plugin, index) => {
    const entryLabel = `${label}[${index}]`;
    const entry = typeof plugin === 'string' ? { name: plugin } : plugin;
    if (!isPlainObject(entry)) {
      fail(errors, `${entryLabel} must be an object with a plugin name`);
      return;
    }
    checkAllowlist(errors, entryLabel, entry, new Set(['name', 'enabled']));
    checkText(errors, `${entryLabel}.name`, entry.name,
      { max: 300, singleLine: true });
    if (typeof entry.name === 'string'
        && (/[/\\]/.test(entry.name) || entry.name.includes('..')
          || !/\.(esp|esm|esl)$/i.test(entry.name))) {
      fail(errors, `${entryLabel}.name must be a bare .esp, .esm, or .esl file name`);
    }
    if (entry.enabled !== undefined && typeof entry.enabled !== 'boolean') {
      fail(errors, `${entryLabel}.enabled must be true or false`);
    }
  });
}

// A portable mod reference inside a mod rule. Text fields are
// checked like any other listing text, and a repository reference
// to a required prerequisite is refused: exported rules only ever
// point at mods the collection carries, and prerequisites are
// never carried.
function validateModReference(errors, label, reference) {
  if (!isPlainObject(reference)) {
    fail(errors, `${label} must be an object`);
    return;
  }
  checkAllowlist(errors, label, reference, new Set([
    'description', 'gameId', 'logicalFileName', 'repo', 'tag',
    'versionMatch', 'archiveId',
  ]));
  checkText(errors, `${label}.description`, reference.description,
    { max: 300, required: false, singleLine: true });
  checkText(errors, `${label}.logicalFileName`, reference.logicalFileName,
    { max: 300, required: false, singleLine: true });
  checkText(errors, `${label}.tag`, reference.tag,
    { max: 300, required: false, singleLine: true });
  checkText(errors, `${label}.versionMatch`, reference.versionMatch,
    { max: 60, required: false, singleLine: true });
  checkText(errors, `${label}.archiveId`, reference.archiveId,
    { max: 300, required: false, singleLine: true });
  if (reference.gameId !== undefined && !REF_GAME_IDS.has(reference.gameId)) {
    fail(errors, `${label}.gameId is not a known game`);
  }
  const names = [
    compactName(reference.description),
    compactName(reference.logicalFileName),
  ];
  if (names.some(looksLikeBaseMod)
      || PREREQUISITE_NAME_PHRASES.some(
        (phrase) => names.some((name) => name.includes(phrase)))) {
    fail(errors, `${label} references the base mod or a required prerequisite`);
  }
  if (reference.repo !== undefined) {
    const repo = reference.repo;
    if (!isPlainObject(repo)) {
      fail(errors, `${label}.repo must be an object`);
      return;
    }
    checkAllowlist(errors, `${label}.repo`, repo, new Set([
      'repository', 'gameId', 'modId', 'fileId',
    ]));
    if (repo.repository !== 'nexus') {
      fail(errors, `${label}.repo.repository must be "nexus"`);
    }
    if (repo.gameId !== undefined && !REF_GAME_IDS.has(repo.gameId)) {
      fail(errors, `${label}.repo.gameId is not a known game`);
    }
    const positiveId = (value) => (Number.isInteger(value) && value > 0)
      || (typeof value === 'string' && /^[0-9]+$/.test(value)
        && Number(value) > 0);
    if (!positiveId(repo.modId)) {
      fail(errors, `${label}.repo.modId must be a positive Nexus mod id`);
    } else {
      const domainName = repo.gameId === 'falloutnv'
        ? 'newvegas' : repo.gameId;
      if (isPrerequisiteIdentity(domainName, Number(repo.modId))
          || PREREQUISITE_NEXUS_ID_NUMBERS.has(Number(repo.modId))) {
        fail(errors, `${label} references a required Fallout 34 prerequisite`);
      }
    }
    if (repo.fileId !== undefined && !positiveId(repo.fileId)) {
      fail(errors, `${label}.repo.fileId must be a positive Nexus file id`);
    }
  }
}

function validateModRules(errors, value) {
  if (value === undefined) return;
  if (!Array.isArray(value) || value.length > MAX_MOD_RULES) {
    fail(errors, `collection.json modRules must be a list of at most ${MAX_MOD_RULES} rules`);
    return;
  }
  value.forEach((rule, index) => {
    const label = `modRules[${index}]`;
    if (!isPlainObject(rule)) {
      fail(errors, `${label} must be an object`);
      return;
    }
    checkAllowlist(errors, label, rule,
      new Set(['type', 'source', 'reference', 'comment']));
    if (!['before', 'after', 'conflicts'].includes(rule.type)) {
      fail(errors, `${label}.type must be before, after, or conflicts`);
    }
    checkText(errors, `${label}.comment`, rule.comment,
      { max: 500, required: false });
    validateModReference(errors, `${label}.source`, rule.source);
    validateModReference(errors, `${label}.reference`, rule.reference);
  });
}

function validatePluginRules(errors, value) {
  if (value === undefined) return;
  if (!isPlainObject(value)) {
    fail(errors, 'collection.json pluginRules must be an object');
    return;
  }
  checkAllowlist(errors, 'pluginRules', value,
    new Set(['plugins', 'groups']));
  if (value.plugins !== undefined) {
    if (!Array.isArray(value.plugins)
        || value.plugins.length > MAX_PLUGINS) {
      fail(errors, `pluginRules.plugins must be a list of at most ${MAX_PLUGINS} rules`);
    } else {
      value.plugins.forEach((rule, index) => {
        const label = `pluginRules.plugins[${index}]`;
        if (!isPlainObject(rule)) {
          fail(errors, `${label} must be an object`);
          return;
        }
        checkAllowlist(errors, label, rule, new Set([
          'name', 'type', 'reference', 'comment', 'group',
        ]));
        checkText(errors, `${label}.name`, rule.name,
          { max: 300, singleLine: true });
        checkText(errors, `${label}.reference`, rule.reference,
          { max: 300, required: false, singleLine: true });
        checkText(errors, `${label}.group`, rule.group,
          { max: 300, required: false, singleLine: true });
        checkText(errors, `${label}.comment`, rule.comment,
          { max: 500, required: false });
        if (rule.type !== undefined
            && !['before', 'after', 'conflicts', 'requires', 'recommends']
              .includes(rule.type)) {
          fail(errors, `${label}.type is not a known plugin rule type`);
        }
      });
    }
  }
  if (value.groups !== undefined) {
    if (!Array.isArray(value.groups) || value.groups.length > MAX_PLUGINS) {
      fail(errors, `pluginRules.groups must be a list of at most ${MAX_PLUGINS} groups`);
    } else {
      value.groups.forEach((group, index) => {
        const label = `pluginRules.groups[${index}]`;
        const entry = typeof group === 'string' ? { name: group } : group;
        if (!isPlainObject(entry)) {
          fail(errors, `${label} must be a group name or object`);
          return;
        }
        checkAllowlist(errors, label, entry, new Set(['name', 'description']));
        checkText(errors, `${label}.name`, entry.name,
          { max: 300, singleLine: true });
        checkText(errors, `${label}.description`, entry.description,
          { max: 500, required: false });
      });
    }
  }
}

function validateCollectionConfig(errors, value) {
  if (value === undefined) return;
  if (!isPlainObject(value)) {
    fail(errors, 'collection.json collectionConfig must be an object');
    return;
  }
  checkAllowlist(errors, 'collectionConfig', value, new Set([
    'recommendNewProfile', 'referenceTagScheme',
  ]));
  if (value.recommendNewProfile !== undefined
      && typeof value.recommendNewProfile !== 'boolean') {
    fail(errors, 'collectionConfig.recommendNewProfile must be true or false');
  }
  checkText(errors, 'collectionConfig.referenceTagScheme',
    value.referenceTagScheme,
    { max: 30, required: false, singleLine: true });
}

function validateFallout34Block(errors, value) {
  if (value === undefined) return;
  if (!isPlainObject(value)) {
    fail(errors, 'collection.json fallout34 must be an object');
    return;
  }
  checkAllowlist(errors, 'fallout34', value, FALLOUT34_FIELDS);
  if (value.version !== undefined && value.version !== 1) {
    fail(errors, 'fallout34.version must be 1');
  }
  checkText(errors, 'fallout34.runtimeKey', value.runtimeKey,
    { max: 30, required: false, singleLine: true });
  checkText(errors, 'fallout34.summary', value.summary,
    { max: 280, required: false, singleLine: true });
  if (value.registry !== undefined) {
    if (!isPlainObject(value.registry)) {
      fail(errors, 'fallout34.registry must be an object');
    } else {
      checkAllowlist(errors, 'fallout34.registry', value.registry,
        new Set(['collectionId']));
      const stamped = value.registry.collectionId;
      if (stamped !== undefined
          && (typeof stamped !== 'string'
            || !COLLECTION_ID_RE.test(stamped) || stamped.length > 80)) {
        fail(errors, 'fallout34.registry.collectionId must be lowercase words '
          + 'joined by hyphens');
      }
    }
  }
  validatePlugins(errors, 'fallout34.plugins', value.plugins);
  if (value.optionalComponents !== undefined) {
    if (!Array.isArray(value.optionalComponents)
        || value.optionalComponents.length > 64) {
      fail(errors, 'fallout34.optionalComponents must be a list of at most 64 entries');
    } else {
      value.optionalComponents.forEach((component, index) => {
        checkText(errors, `fallout34.optionalComponents[${index}]`,
          component, { max: 120, singleLine: true });
      });
    }
  }
  if (value.wizard !== undefined) {
    if (!isPlainObject(value.wizard)) {
      fail(errors, 'fallout34.wizard must be an object');
    } else {
      checkAllowlist(errors, 'fallout34.wizard', value.wizard, WIZARD_FIELDS);
      for (const field of WIZARD_BOOLEAN_FIELDS) {
        if (value.wizard[field] !== undefined
            && typeof value.wizard[field] !== 'boolean') {
          fail(errors, `fallout34.wizard.${field} must be true or false`);
        }
      }
      if (value.wizard.instructionsTemplate !== undefined
          && !['assumed-prerequisites', 'custom']
            .includes(value.wizard.instructionsTemplate)) {
        fail(errors, 'fallout34.wizard.instructionsTemplate is not a known template');
      }
      if (value.wizard.art !== undefined
          && !['none', 'custom'].includes(value.wizard.art)) {
        fail(errors, 'fallout34.wizard.art must be "none" or "custom"');
      }
      checkText(errors, 'fallout34.wizard.customInstructions',
        value.wizard.customInstructions, { max: 8000, required: false });
    }
  }
}

// Every string anywhere in the manifest faces the plain-text and
// control-character rules, including fields nested inside the
// allowlisted structures above, so no text field escapes checking
// by hiding one level deeper than expected.
function checkAllStrings(errors, value, label, depth = 0, budget = { left: 200000 }) {
  if (depth > 10 || budget.left <= 0) {
    fail(errors, 'collection.json is nested too deeply or has too many fields');
    return;
  }
  if (typeof value === 'string') {
    budget.left -= 1;
    if (value.length > 8000) {
      fail(errors, `${label} is longer than 8000 characters`);
    }
    if (CONTROL_RE.test(value) || BIDI_OR_BOM_RE.test(value)) {
      fail(errors, `${label} must not contain control characters`);
    }
    if (/<\/?[a-z][^>]*>/i.test(value) || /javascript\s*:/i.test(value)
        || /data\s*:\s*text\/html/i.test(value)) {
      fail(errors, `${label} must be plain text, without markup or script`);
    }
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((entry, index) => {
      checkAllStrings(errors, entry, `${label}[${index}]`, depth + 1, budget);
    });
    return;
  }
  if (isPlainObject(value)) {
    for (const [key, entry] of Object.entries(value)) {
      budget.left -= 1;
      checkAllStrings(errors, entry, `${label}.${key}`, depth + 1, budget);
    }
  }
}

export function validateManifest(manifest) {
  const errors = [];
  if (!isPlainObject(manifest)) {
    return ['collection.json must contain a JSON object'];
  }
  checkAllowlist(errors, 'collection.json', manifest, MANIFEST_FIELDS);
  const info = manifest.info;
  if (!isPlainObject(info)) {
    fail(errors, 'collection.json info must be an object');
  } else {
    checkAllowlist(errors, 'info', info, INFO_FIELDS);
    checkText(errors, 'info.name', info.name,
      { max: 120, singleLine: true });
    checkText(errors, 'info.author', info.author,
      { max: 120, singleLine: true });
    checkText(errors, 'info.description', info.description, { max: 8000 });
    checkText(errors, 'info.installInstructions', info.installInstructions,
      { max: 8000, required: false });
    if (info.authorUrl) {
      checkHttpsUrl(errors, 'info.authorUrl', info.authorUrl);
    } else if (info.authorUrl !== undefined
        && typeof info.authorUrl !== 'string') {
      fail(errors, 'info.authorUrl must be a string');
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
          checkText(errors, `info.gameVersions[${index}]`, version,
            { max: 30, singleLine: true });
        });
      }
    }
    const compactInfoName = compactName(info.name);
    if (looksLikeBaseMod(compactInfoName)) {
      fail(errors, 'info.name looks like the Fallout 34 base mod or the '
        + 'Prerequisites collection, which must not be listed as a '
        + 'community collection');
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

  validateModRules(errors, manifest.modRules);
  validatePlugins(errors, 'collection.json plugins', manifest.plugins);
  validatePluginRules(errors, manifest.pluginRules);
  validateCollectionConfig(errors, manifest.collectionConfig);
  validateFallout34Block(errors, manifest.fallout34);
  checkAllStrings(errors, manifest, 'collection.json');
  return [...new Set(errors)];
}

// JPEG structure reader. Walks every segment, then the entropy-coded
// scan data, to the end-of-image marker. A tile is accepted only as
// one complete JPEG and nothing else: no trailing bytes after EOI
// (a classic place to hide a second payload), and no metadata
// segments that carry arbitrary text or location data (EXIF/XMP in
// APP1, Photoshop data in APP13, free-text COM). The extension's
// canvas export writes none of those; a tile that has them is
// refused rather than stripped, because this checker cannot
// re-encode the image. Returns { dimensions, errors }.
export function parseJpeg(buffer) {
  const errors = [];
  if (!Buffer.isBuffer(buffer) || buffer.length < 4
      || buffer[0] !== 0xff || buffer[1] !== 0xd8) {
    return { dimensions: null, errors: ['not a JPEG (no start-of-image marker)'] };
  }
  let dimensions = null;
  let sawScan = false;
  let offset = 2;
  while (offset < buffer.length) {
    // Segment markers may be preceded by fill 0xff bytes.
    if (buffer[offset] !== 0xff) {
      errors.push('malformed JPEG segment');
      return { dimensions, errors };
    }
    let markerAt = offset + 1;
    while (markerAt < buffer.length && buffer[markerAt] === 0xff) {
      markerAt += 1;
    }
    if (markerAt >= buffer.length) break;
    const marker = buffer[markerAt];
    offset = markerAt + 1;
    if (marker === 0xd9) { // EOI
      if (!sawScan) errors.push('JPEG has no image scan data');
      if (offset !== buffer.length) {
        errors.push('tile.jpg has trailing data after the end of the JPEG');
      }
      return { dimensions, errors };
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
      continue; // standalone markers carry no payload
    }
    if (offset + 2 > buffer.length) break;
    const length = buffer.readUInt16BE(offset);
    if (length < 2 || offset + length > buffer.length) {
      errors.push('malformed JPEG segment length');
      return { dimensions, errors };
    }
    const payload = buffer.subarray(offset + 2, offset + length);
    if (marker === 0xe1) {
      errors.push('tile.jpg carries an APP1 metadata segment (EXIF/XMP); '
        + 're-export the tile without metadata');
    } else if (marker === 0xed) {
      errors.push('tile.jpg carries an APP13 metadata segment; '
        + 're-export the tile without metadata');
    } else if (marker === 0xfe) {
      errors.push('tile.jpg carries a JPEG comment segment; '
        + 're-export the tile without metadata');
    }
    const isStartOfFrame = marker >= 0xc0 && marker <= 0xcf
      && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isStartOfFrame) {
      if (length < 7) {
        errors.push('malformed JPEG start-of-frame segment');
        return { dimensions, errors };
      }
      if (!dimensions) {
        dimensions = {
          height: buffer.readUInt16BE(offset + 3),
          width: buffer.readUInt16BE(offset + 5),
        };
      }
    }
    offset += length;
    if (marker === 0xda) { // SOS: entropy-coded data follows
      sawScan = true;
      // Scan until the next real marker: 0xff00 is an escaped data
      // byte, 0xffd0-0xffd7 are restart markers; anything else ends
      // the scan (EOI, or another segment in a progressive JPEG).
      while (offset < buffer.length) {
        if (buffer[offset] !== 0xff) { offset += 1; continue; }
        const next = buffer[offset + 1];
        if (next === undefined) { offset = buffer.length; break; }
        if (next === 0x00 || (next >= 0xd0 && next <= 0xd7)) {
          offset += 2;
          continue;
        }
        if (next === 0xff) { offset += 1; continue; } // fill byte
        break;
      }
    }
  }
  errors.push('tile.jpg is truncated (no end-of-image marker)');
  return { dimensions, errors };
}

export function jpegDimensions(buffer) {
  return parseJpeg(buffer).dimensions;
}

export function validateTile(buffer) {
  const errors = [];
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    return ['tile.jpg is missing or empty'];
  }
  if (buffer.length > MAX_TILE_BYTES) {
    fail(errors, `tile.jpg is larger than ${MAX_TILE_BYTES} bytes`);
  }
  const { dimensions, errors: jpegErrors } = parseJpeg(buffer);
  for (const error of jpegErrors) {
    fail(errors, error.startsWith('tile.jpg') ? error : `tile.jpg: ${error}`);
  }
  if (!dimensions) {
    if (jpegErrors.length === 0) {
      fail(errors, 'tile.jpg is not a readable JPEG');
    }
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
//
// Zip-bomb defence is layered: the declared uncompressed size must
// be within the per-entry cap, decompression itself is capped with
// maxOutputLength at the same bound (so a lying header cannot make
// the process allocate past it), and the actual output must match
// the declared size and CRC exactly. The central directory must
// agree with the local headers and end exactly where the
// end-of-central-directory record begins, with no trailing bytes.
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
  const centralSize = buffer.readUInt32LE(eocd + 12);
  let offset = buffer.readUInt32LE(eocd + 16);
  const commentLength = buffer.readUInt16LE(eocd + 20);
  if (eocd + 22 + commentLength !== buffer.length) {
    return { errors: ['zip file has trailing data after its central directory'], files };
  }
  if (offset + centralSize !== eocd) {
    return { errors: ['zip central directory does not end where it should'], files };
  }
  if (count > 8) {
    return { errors: ['collection zip must contain only collection.json and gameart.jpg'], files };
  }
  const entryCaps = new Map([
    ['collection.json', MAX_MANIFEST_BYTES],
    ['gameart.jpg', MAX_TILE_BYTES],
  ]);
  for (let n = 0; n < count; n += 1) {
    if (offset + 46 > eocd
        || buffer.readUInt32LE(offset) !== 0x02014b50) {
      errors.push('zip central directory is malformed');
      break;
    }
    const flags = buffer.readUInt16LE(offset + 8);
    const method = buffer.readUInt16LE(offset + 10);
    const crc = buffer.readUInt32LE(offset + 16);
    const compressedSize = buffer.readUInt32LE(offset + 20);
    const size = buffer.readUInt32LE(offset + 24);
    const nameLength = buffer.readUInt16LE(offset + 28);
    const extraLength = buffer.readUInt16LE(offset + 30);
    const entryCommentLength = buffer.readUInt16LE(offset + 32);
    const localOffset = buffer.readUInt32LE(offset + 42);
    if (offset + 46 + nameLength + extraLength + entryCommentLength > eocd) {
      errors.push('zip central directory is malformed');
      break;
    }
    const name = buffer.toString('utf8', offset + 46, offset + 46 + nameLength);
    offset += 46 + nameLength + extraLength + entryCommentLength;

    if (!entryCaps.has(name)) {
      errors.push(`collection zip contains unexpected entry "${singleLine(name)}"`);
      continue;
    }
    if (files.has(name)) {
      errors.push(`collection zip contains "${name}" twice`);
      continue;
    }
    if (flags & 0x0001) {
      errors.push(`zip entry "${name}" is encrypted`);
      continue;
    }
    const cap = entryCaps.get(name);
    if (size > cap) {
      errors.push(`${name} inside the zip is too large`);
      continue;
    }
    if (method === 0 && compressedSize !== size) {
      errors.push(`zip entry "${name}" stored size does not match its header`);
      continue;
    }
    if (compressedSize > MAX_ZIP_BYTES) {
      errors.push(`zip entry "${name}" is too large`);
      continue;
    }
    if (localOffset + 30 > buffer.length
        || buffer.readUInt32LE(localOffset) !== 0x04034b50) {
      errors.push(`zip entry "${name}" has a malformed local header`);
      continue;
    }
    const localMethod = buffer.readUInt16LE(localOffset + 8);
    const localCrc = buffer.readUInt32LE(localOffset + 14);
    const localCompressedSize = buffer.readUInt32LE(localOffset + 18);
    const localSize = buffer.readUInt32LE(localOffset + 22);
    const localNameLength = buffer.readUInt16LE(localOffset + 26);
    const localExtraLength = buffer.readUInt16LE(localOffset + 28);
    const localName = buffer.toString(
      'utf8', localOffset + 30, localOffset + 30 + localNameLength);
    if (localName !== name || localMethod !== method) {
      errors.push(`zip entry "${name}" local header does not match the central directory`);
      continue;
    }
    // Local sizes may be zero when a data descriptor follows the
    // entry; when present they must agree with the central record.
    if ((localCompressedSize !== 0 && localCompressedSize !== compressedSize)
        || (localSize !== 0 && localSize !== size)
        || (localCrc !== 0 && localCrc !== crc)) {
      errors.push(`zip entry "${name}" local header does not match the central directory`);
      continue;
    }
    const dataStart = localOffset + 30 + localNameLength + localExtraLength;
    if (dataStart + compressedSize > buffer.length) {
      errors.push(`zip entry "${name}" is truncated`);
      continue;
    }
    const compressed = buffer.subarray(dataStart, dataStart + compressedSize);
    let data;
    try {
      if (method === 0) data = Buffer.from(compressed);
      else if (method === 8) {
        data = zlib.inflateRawSync(compressed, { maxOutputLength: cap });
      } else {
        errors.push(`zip entry "${name}" uses unsupported compression method ${method}`);
        continue;
      }
    } catch {
      errors.push(`zip entry "${name}" does not decompress within its size limit`);
      continue;
    }
    if (data.length !== size) {
      errors.push(`zip entry "${name}" size does not match its header`);
      continue;
    }
    if (crc32(data) !== crc) {
      errors.push(`zip entry "${name}" CRC does not match its header`);
      continue;
    }
    files.set(name, data);
  }
  if (offset !== eocd && errors.length === 0) {
    errors.push('zip central directory is malformed');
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

// Parse a release tag as belonging to exactly this collection: the
// tag must be "<collectionId>-v<version>" with a whole version after
// the boundary, so cleaning up "test" can never match a release of
// "test-v2" (tag "test-v2-v1.0.0" leaves "2-v1.0.0", not a version).
export function parseReleaseTag(tag, collectionId) {
  if (typeof tag !== 'string' || typeof collectionId !== 'string') {
    return null;
  }
  const prefix = `${collectionId}-v`;
  if (!tag.startsWith(prefix)) return null;
  const version = tag.slice(prefix.length);
  return VERSION_RE.test(version) ? version : null;
}

export function isOutdatedReleaseTag(tag, collectionId, currentTag) {
  return tag !== currentTag
    && parseReleaseTag(tag, collectionId) !== null;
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
    detail.plugins = manifest.plugins.map((plugin) => (
      typeof plugin === 'string'
        ? { name: plugin, enabled: true }
        : { name: plugin.name, enabled: plugin.enabled !== false }
    ));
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
  const { errors, index, details, zips } = loadRegistry(root);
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
  return { errors, index, details, zips };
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
