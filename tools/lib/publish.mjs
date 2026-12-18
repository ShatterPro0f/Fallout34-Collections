// Guardrails for automated publishing. Pure functions, tested in
// tools/test.mjs. The publish bot merges a submission pull request only
// when every rule here passes; anything else waits for a maintainer.

const LISTING_FILE_RE =
  /^collections\/([a-z0-9]+(?:-[a-z0-9]+)*)\/(submission\.json|collection\.json|tile\.jpg|detail\.json)$/;

// A publishable pull request touches exactly one listing folder plus
// the generated index. No deletions, no renames, nothing else.
export function classifyChangedFiles(files) {
  const errors = [];
  const collectionIds = new Set();
  let touchesIndex = false;
  if (!Array.isArray(files) || files.length === 0) {
    return { collectionId: null, errors: ['pull request changes no files'] };
  }
  if (files.length > 5) {
    errors.push(`pull request changes ${files.length} files; a listing `
      + 'submission changes at most 5');
  }
  for (const file of files) {
    if (file.status === 'removed') {
      errors.push(`deleting ${file.filename} needs a maintainer`);
      continue;
    }
    if (file.previous_filename) {
      errors.push(`renaming ${file.previous_filename} needs a maintainer`);
      continue;
    }
    if (file.filename === 'index.json') {
      touchesIndex = true;
      continue;
    }
    const match = LISTING_FILE_RE.exec(file.filename);
    if (!match) {
      errors.push(`${file.filename} is outside a listing folder; `
        + 'only collection submissions publish automatically');
      continue;
    }
    collectionIds.add(match[1]);
  }
  if (collectionIds.size !== 1) {
    errors.push('pull request must touch exactly one collection folder');
  }
  if (!touchesIndex) {
    errors.push('pull request does not update the generated index.json');
  }
  return {
    collectionId: collectionIds.size === 1 ? [...collectionIds][0] : null,
    errors,
  };
}

// New listing: the submission's owner must be the pull request author,
// so nobody can register a collection ID in someone else's name. Update: the
// author must be the owner already recorded on main, and the owner
// field cannot change hands through automation.
export function ownershipErrors({ author, baseOwner, submissionOwner }) {
  const errors = [];
  const same = (a, b) => typeof a === 'string' && typeof b === 'string'
    && a.toLowerCase() === b.toLowerCase();
  if (!same(author, submissionOwner)) {
    errors.push(`submission owner "${submissionOwner}" does not match `
      + `pull request author "${author}"`);
  }
  if (baseOwner !== null && !same(author, baseOwner)) {
    errors.push(`this listing belongs to "${baseOwner}"; only that `
      + 'account can publish updates to it');
  }
  if (baseOwner !== null && !same(baseOwner, submissionOwner)) {
    errors.push('listing ownership cannot change through automation; '
      + 'a maintainer handles transfers');
  }
  return errors;
}

// An update must bump the version and keep the original listed date.
// Without the bump, the release tag would collide with the published
// version and users would never see the change as an update.
export function updateErrors({ baseSubmission, submission }) {
  if (!baseSubmission) return [];
  const errors = [];
  const parse = (version) => String(version).split('-')[0]
    .split('.').map((part) => Number.parseInt(part, 10) || 0);
  const base = parse(baseSubmission.version);
  const next = parse(submission.version);
  let greater = false;
  for (let i = 0; i < 3; i += 1) {
    if (next[i] > base[i]) { greater = true; break; }
    if (next[i] < base[i]) break;
  }
  if (!greater) {
    errors.push(`version ${submission.version} does not increase on `
      + `the published ${baseSubmission.version}; bump the version`);
  }
  if (submission.listedAt !== baseSubmission.listedAt) {
    errors.push('listedAt must stay the date the collection was '
      + 'first listed');
  }
  return errors;
}
