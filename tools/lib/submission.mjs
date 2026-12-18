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

// Identity resolution, so creators never track slugs. Priority:
// 1. slug stamped into the exported zip by the extension
//    (fallout34.registry.slug) — survives renames;
// 2. an explicit form slug (maintainer/legacy path);
// 3. the author's existing listing with the same collection name —
//    an update;
// 4. a slug derived from the name, disambiguated with the username
//    when another creator already holds it — a new listing.
export function resolveSlug({
  stampedSlug, formSlug, manifestName, author, existing,
}) {
  if (stampedSlug) return { slug: stampedSlug, errors: [] };
  if (formSlug) return { slug: formSlug, errors: [] };
  const mine = existing.filter(
    (listing) => listing.owner.toLowerCase() === author.toLowerCase());
  const sameName = mine.filter(
    (listing) => slugify(listing.name) === slugify(manifestName));
  if (sameName.length === 1) return { slug: sameName[0].slug, errors: [] };
  if (sameName.length > 1) {
    return {
      slug: null,
      errors: ['you have more than one listing with this name; '
        + 'a maintainer needs to say which one this updates'],
    };
  }
  let slug = slugify(manifestName);
  if (!slug) {
    return {
      slug: null,
      errors: ['could not derive an identity from the collection name'],
    };
  }
  const collision = existing.find((listing) => listing.slug === slug);
  if (collision
      && collision.owner.toLowerCase() !== author.toLowerCase()) {
    slug = `${slug}-${slugify(author)}`.slice(0, 80).replace(/-+$/, '');
  }
  return { slug, errors: [] };
}
