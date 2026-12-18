// Parses a "Submit a collection" issue form body. Creators only drop
// in their exported zip and fill the form; everything else — listing
// files, generated index, validation, release, merge — happens here.

const FIELD_HEADINGS = {
  'Suggested slug': 'slug',
  'Collection version': 'version',
  'Card summary': 'summary',
  'Content notes (optional)': 'contentNotes',
  'Exported collection zip': 'zip',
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
  for (const required of ['version', 'summary', 'zip']) {
    if (!fields[required]) {
      errors.push(`the form is missing ${required}`);
    }
  }
  // The zip must be a GitHub issue attachment, never an arbitrary
  // link: the bot downloads exactly what was attached to the issue.
  const attachment = /https:\/\/github\.com\/user-attachments\/files\/[^\s)]+/
    .exec(fields.zip || '');
  if (fields.zip && !attachment) {
    errors.push('attach the exported zip to the issue itself; '
      + 'links to file hosts are not accepted');
  }
  const contentNotes = fields.contentNotes
    ? fields.contentNotes.split(';').map((note) => note.trim())
      .filter(Boolean)
    : [];
  return {
    errors,
    slug: fields.slug?.trim(),
    version: fields.version?.trim(),
    summary: fields.summary?.trim(),
    contentNotes,
    zipUrl: attachment ? attachment[0] : null,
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
