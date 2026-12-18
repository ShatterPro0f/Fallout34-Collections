# Registry design

How this repository works, and the reasoning a future maintainer (or a
curious user auditing what the extension downloads) needs.

Fallout 34 is Cobalt Mods' converter and the converted game. This
repository and the Fallout 34 Support Vortex extension are separate
work that supports it; nothing here speaks for Cobalt Mods.

## The idea

Sharing a Fallout 34 collection used to mean sending someone a zip file
to import by hand. That works, but there is no shelf to browse. This
repository is the shelf: a public list of collections that the
extension's Fallout 34 Collections tab shows as cards. The extension
reads the list, shows the cards, and when a user clicks Add, downloads
that collection's zip and hands it to the same import flow a hand-sent
zip uses. GitHub is the filing cabinet; the extension is the shopfront.
Nothing about how collections install changes.

## Promises

1. **No contact before consent.** The extension does not talk to GitHub
   at all — not at startup, not in the background, not once — until the
   user reads a plain disclosure and clicks Approve. Refusing leaves
   browsing switched off and disconnected, with Import from zip working
   exactly as before, and a clear button to change their mind later.
2. **No GitHub sign-in for browsing or installing, ever.** Approving
   browsing is not signing in, creates no account, and asks for no
   credentials. The only sign-in anywhere is the optional extra of
   publishing your own collection from the Workshop tab, chosen
   explicitly there, with manual submission in the creator's own
   browser as an equal alternative. The password is entered only on
   GitHub's own page; the extension never sees it.
3. **Nothing runs.** The registry is data: names, descriptions,
   pictures, and links. No code from the registry ever executes on a
   user's machine, and all registry text renders as plain text.
4. **Creators own their collections.** Listing is not endorsement or
   verification; whether a collection works and whether its
   description is accurate are the creator's responsibility alone,
   stated in a disclaimer up front. Automated checks gate safety and
   format, and passing submissions publish without a maintainer
   approving each upload. Maintainers keep takedown power.

## Why a public repository

The extension reads these files anonymously, with no account and no
token, for every user. A private repository would force either a
shipped secret key (anyone could extract and abuse it) or every user
having a GitHub account and logging in (unacceptable friction for
browsing a shelf). Public also means anyone can audit exactly what the
extension will download, which is the trust argument in our favour.
There is nothing secret in a catalogue.

This repository is separate from the extension repository because one
is code and the other is catalogue data; they change at different
rates and for different reasons, and a mistake in one should never
touch the other.

## Data formats

### `index.json` — the shelf

One entry per collection, card information only: collectionId, name, author,
summary, version, listed/updated dates, mod counts, size, tile and
detail paths, and the download block (release URL, SHA-256, size).
Roughly 590 bytes per collection, so a thousand collections is about
0.6 MB — one quick download, cached, refreshed conditionally (ETag) at
most every 15–30 minutes while browsing or from a labelled
update-check button, never per-card or per-scroll.

Download counts are deliberately not in the index. If they are ever
shown, they come from GitHub's release-asset counter at display time
and are labelled "downloads", never "installs", because re-downloads
and bots inflate them.

### `collections/<collection-id>/detail.json` — one collection's mod list

Fetched only when a card is clicked, then cached. About 21 KB for a
100-mod collection. It carries the same information the exported
manifest does — each mod's name, origin game, required or recommended,
version policy, and source — in a display shape, so the detail view
can show the full list before the user commits to Add. The zip remains
the source of truth for installing; the detail file is for reading.

### Tile art

464×580 portrait JPEG, at most 200 KB, matching the extension's
Collection Art editor. Art is never inside `index.json`; the extension
loads each tile lazily as its card scrolls into view and caches it, so
opening the tab does not download a thousand pictures.

### The collection zip

Exactly what Export produces: `collection.json` plus `gameart.jpg`.
The registry adds nothing to it and changes nothing in it. A zip
downloaded from the registry and a zip a friend sent are the same
thing, and both import through the same path.

The release zip is generated deterministically from the listing's
`collection.json` and `tile.jpg` (stored entries, fixed timestamps),
so its SHA-256 is stable and can be recorded in the index before the
release exists. The extension verifies the downloaded zip against
that fingerprint before importing; a mismatch stops everything with a
plain error and deletes the download.

### Generated, never hand-edited

Creators never hand-edit `index.json` or a detail file. The generator
(`tools/generate.mjs`) builds both from the listing source files —
name, author, mod count, art, hash — so a shared index cannot collect
merge conflicts or typos from submitters. CI regenerates and fails any
pull request where the committed files differ. GitHub does not do this
natively; it is our own automation, run by GitHub Actions on each
submission, locked down so checking a stranger's files cannot touch
anything else in the repository.

## How a collection gets listed

Doors, same room:

1. **Upload from the Collections Workshop tab, signed in to GitHub**
   (planned primary door): an Upload action where the collection was
   built exports it, shows a short GitHub device code, and opens
   GitHub's device sign-in page. Once the creator approves, the
   extension forks this repository to the creator's account (first
   time only), creates a branch, commits the listing folder, and opens
   the pull request. The creator never attaches a zip or fills in a
   form. A GitHub account is still required — that is the identity and
   spam-control layer — but the upload itself is not manual.
2. **Manual submission in the creator's browser** (equal fallback):
   the same Upload action exports the zip and opens the submission
   form with name, author, and description prefilled; the creator
   signs in on GitHub themselves and attaches the zip. No token in the
   extension, no broad permission.
3. **Issue form:** the creator opens the "Submit a collection" issue,
   fills in the details, and attaches the exported zip. A maintainer
   turns it into a listing with `tools/import-zip.mjs`.
4. **Pull request:** the creator adds `collections/<collection-id>/` directly
   and runs the generator; CI checks the result.

Removing the GitHub account requirement entirely would need a trusted
intermediary — a small submission service, or a Discord bot if Cobalt's
server ever wants one — that receives the collection, runs the same
checks, and opens the same pull request with its own credential, never
merging. That trades the account requirement for running
infrastructure: uptime, spam control on an anonymous upload endpoint,
and a credential worth protecting. It is a later decision, only if
creators actually bounce off the account requirement.

### Automated checks

Every submission pull request runs `tools/validate.mjs`, which fails
if:

- a listing folder holds anything beyond `submission.json`,
  `collection.json`, `tile.jpg`, and the generated `detail.json`;
- the manifest does not parse, names no mods, duplicates a mod, or
  disagrees with the generated index/detail entry;
- any mod source is malformed: Nexus entries need a real domain and
  mod id, exact policy needs a file id, direct/browse entries need a
  valid https link, no `file://`, no plain http, no link shorteners;
- the Fallout 34 base mod, the Prerequisites collection, or any
  prerequisite mod leaked into the collection;
- the tile is not a 464×580 JPEG within the size cap;
- text fields contain markup or script;
- `index.json` or a detail file differs from the generated output,
  which covers a wrong recorded hash.

### Automated publishing, creator responsibility

The checker is the gate for safety and format only. It does not verify
that a collection works or that its description is accurate; contents
are the original creators' responsibility, stated in a disclaimer in
the browsing disclosure and on listings.

The Validate workflow triggers on `pull_request_target`: GitHub runs
the trusted base branch's workflow and checker regardless of fork
workflow approval settings, so first-time contributors need no
maintainer approval for the check to run. The submission is checked
out as data and never executed.

Publishing automation (not yet built) merges a passing pull request
only when it touches a single `collections/<collection-id>/` folder plus the
generated index entries, an update to an existing collectionId comes from its
owning account, and the release zip is generated by automation.
Anything touching tools, workflows, docs, schemas, or CODEOWNERS
needs a maintainer. Merging is publishing: the next catalogue refresh
puts the card on the shelf. The collectionId never changes across versions,
so installed copies and the listing stay connected.

## What the extension never does

- Never sends the user's mod list, profile, or identity anywhere.
- Never downloads a collection without the user clicking Add.
- Never installs or enables anything from the registry by itself;
  Resume and the optional-mods choice stay the user's, through native
  Vortex.
- Never executes registry content, and renders all registry text as
  plain text.
- Never queries GitHub while Fallout 34 is not the active game.
- Never asks for a GitHub sign-in anywhere except the optional
  Workshop upload flow — not for browsing, installing, creating, or
  exporting a collection.
- If GitHub is unreachable, shows the cached shelf with a "last
  checked" time, or an honest offline message. Installed collections
  never depend on the registry being up.

## Risks and honest limits

- **Trust perception** is the main risk, and the consent gate is the
  answer. Some users will still refuse; refusal is a supported state,
  not a failure.
- **GitHub's terms:** a small public JSON catalogue and kilobyte
  release files are ordinary GitHub use. Mods download from their real
  homes. If scale ever changed that, the format moves hosts without
  changing shape.
- **Rate limits:** reading public files this way does not consume the
  metered API allowance in any meaningful amount; the cache cadence
  keeps it to a handful of requests per user per day at most.
- **Stale or abandoned listings:** creators vanish. Listings carry
  listed/updated dates, and maintainers can delist. A stale shelf is
  worse than none, so delisting is a normal tool, not a punishment.
- **Moderation load:** every listing is a human decision. At community
  scale that is minutes per collection.
- **One maintainer:** the repository owner is a single point of
  failure. Branch rules and public history mean the catalogue survives
  and can be forked even if maintenance pauses; the extension can be
  repointed by update.
