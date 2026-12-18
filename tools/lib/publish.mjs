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

// A bot-opened submission pull request: opened by github-actions[bot]
// from a submission/ branch in this repository (not a fork branch
// that happens to share the name). Only these get bot treatment —
// branch deletion after merge, and closing the submission issue.
export function isBotSubmissionPr(pr, repo) {
  return pr?.user?.login === 'github-actions[bot]'
    && typeof pr?.head?.ref === 'string'
    && pr.head.ref.startsWith('submission/')
    && pr.head?.repo?.full_name === repo;
}

// The submission issue a bot pull request closes, bound three ways:
// the branch name the submit workflow creates
// (submission/<collectionId>-<issue>), the "Closes #<issue>" line in
// the body, and the collection being published must all agree. A
// human pull request body mentioning "Closes #N" closes nothing
// through this bot, and neither does a bot-shaped branch whose
// numbers disagree.
export function botSubmissionIssue(pr, repo, collectionId) {
  if (!isBotSubmissionPr(pr, repo)) return null;
  const branch = /^submission\/([a-z0-9]+(?:-[a-z0-9]+)*)-([0-9]+)$/
    .exec(pr.head.ref);
  if (!branch || branch[1] !== collectionId) return null;
  const closes = /(?:^|\n)\s*Closes #([0-9]+)\.?\s*(?:\n|$)/.exec(pr.body || '')
    || /Closes #([0-9]+)\./.exec(pr.body || '');
  if (!closes || closes[1] !== branch[2]) return null;
  const issue = Number(branch[2]);
  return Number.isInteger(issue) && issue > 0 ? issue : null;
}

// The Validate registry check run for one exact commit, verified as
// GitHub Actions' own check (app slug "github-actions"), not merely
// a check that shares the name — any GitHub App can create a check
// run with any name on a commit it can reach. Returns
// 'success' | 'failed' | 'pending' | 'missing'. A success for the
// exact commit settles it (the content is identical by hash); a
// still-running check outranks an older failure, because a re-run
// may be the one that passes.
export function validateCheckState(checkRuns, headSha) {
  const relevant = (Array.isArray(checkRuns) ? checkRuns : [])
    .filter((check) => check?.name === 'Validate registry'
      && check?.head_sha === headSha
      && check?.app?.slug === 'github-actions');
  if (relevant.length === 0) return 'missing';
  if (relevant.some((check) => check.status === 'completed'
      && check.conclusion === 'success')) return 'success';
  if (relevant.some((check) => check.status !== 'completed')) {
    return 'pending';
  }
  return 'failed';
}
