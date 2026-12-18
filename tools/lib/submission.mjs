// Parses a "Submit a collection" issue form body. Creators only drop
// in their exported zip and fill the form; everything else — listing
// files, generated index, validation, release, merge — happens here.

const FIELD_HEADINGS = {
  'Suggested collectionId': 'collectionId',
  'Collection version': 'version',
  'Collection summary (optional)': 'summary',
  'Collection summary': 'summary',
  'Content notes (optional)': 'contentNotes',
  'Exported collection zip': 'zip',
  'Confirmations': 'confirmations',
};

export function parseSubmissionIssue(body) {
  const fields = {};
  const sections = String(body || '').split(/^###\s+/m).slice(1);
  for (const section of sections) {
    const newline = section.indexOf('\n');
    if (newline < 0) continue;
    const heading = section.slice(0, newline).trim();
    const value = section.slice(newline + 1).trim();
    const key = FIELD_HEADINGS[heading];
    if (key) fields[key] = value === '_No response_' ? '' : value;
  }
  const errors = [];
  for (const required of ['version', 'zip']) {
    if (!fields[required]) {
      errors.push(`the form is missing ${required}`);
    }
  }
  // The zip must be a GitHub issue attachment, never an arbitrary
  // link: the bot downloads exactly what was attached to the issue.
  // The whole URL must match the attachment shape — numeric file id
  // and one plain .zip file name, no extra path segments, no query,
  // no fragment, no percent-encoding, no traversal — so nothing can
  // be smuggled past the prefix into a different download.
  const candidates = (fields.zip || '')
    .match(/https:\/\/github\.com\/user-attachments\/[^\s)<>"']+/g) || [];
  const attachmentRe =
    /^https:\/\/github\.com\/user-attachments\/files\/([0-9]+)\/([A-Za-z0-9][A-Za-z0-9._-]*\.zip)$/i;
  const valid = candidates.filter((candidate) => {
    const match = attachmentRe.exec(candidate);
    return match && !match[2].includes('..');
  });
  const attachment = valid.length > 0 ? [valid[0]] : null;
  if (fields.zip && !attachment) {
    errors.push('attach the exported zip to the issue itself; '
      + 'links to file hosts are not accepted');
  }
  if (new Set(valid).size > 1) {
    errors.push('attach exactly one exported zip to the issue');
  }
  const contentNotes = fields.contentNotes
    ? fields.contentNotes.split(';').map((note) => note.trim())
      .filter(Boolean)
    : [];
  return {
    errors,
    collectionId: fields.collectionId?.trim(),
    version: fields.version?.trim(),
    summary: fields.summary?.trim(),
    contentNotes,
    zipUrl: attachment ? attachment[0] : null,
    renamed: /\[x\][^\n]*renamed/i.test(fields.confirmations || ''),
  };
}

export function slugify(name) {
  return String(name || '')
    .toLowerCase()
    .normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80)
    .replace(/-+$/g, '');
}

// Identity: a random ID generated for the collection and stamped
// into the exported zip by the extension (fallout34.registry.collectionId).
// It is specific to the collection, survives renames, and creators
// never see or track it. An export without the stamp was not made
// by a current extension and is refused: update the extension and
// export again.
import { randomBytes } from 'node:crypto';

const ID_ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789';

export function generateCollectionId() {
  const bytes = randomBytes(12);
  let id = '';
  for (const byte of bytes) id += ID_ALPHABET[byte % ID_ALPHABET.length];
  return `f34-${id}`;
}

export function resolveCollectionId({ stampedCollectionId }) {
  if (stampedCollectionId) {
    return { collectionId: stampedCollectionId, errors: [] };
  }
  return {
    collectionId: null,
    errors: ['this zip carries no collection ID, so it was not '
      + 'exported by a current version of the extension; update the '
      + 'extension, export the collection again, and resubmit'],
  };
}
