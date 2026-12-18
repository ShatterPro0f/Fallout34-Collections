# Submitting a collection

Thanks for sharing a collection. This page is the whole process; there
is no hidden second step.

## Before you submit

1. Build the collection in Vortex with the Fallout 34 Wizard and export
   it. The export is a zip holding `collection.json` and `gameart.jpg`.
2. Test the round trip yourself if you can: import the zip into a fresh
   profile and Resume it. A collection that only works on the machine
   that made it helps nobody.
3. Make sure the collection does **not** carry the Fallout 34 base mod,
   the Prerequisites collection, or any prerequisite mod. The wizard
   excludes those by default; leave the exclusions on. The automated
   checker rejects listings that carry them.
4. Card art is 464×580 portrait. The Collection Art tab in Vortex
   produces exactly that.

## Door 1: the issue form

Open a [Submit a collection](../../issues/new?template=submit-collection.yml)
issue, fill in every field, and attach the exported zip. This is the
easiest door and needs no tooling on your side beyond a GitHub account
for the issue itself. Your collection's contents are your
responsibility: listing does not verify that it works or that its
description is accurate.

Browsing and installing collections never need a GitHub account. The
account is only for submitting, because it is the identity and
spam-control layer for the shelf.

## Door 2: a pull request

1. Fork this repository.
2. Create `collections/<slug>/` where `<slug>` is a permanent,
   lowercase, hyphenated identity for your collection, for example
   `capital-wasteland-overhaul`. It never changes across versions.
3. Put three files in it:
   - `collection.json` — from your exported zip, unchanged.
   - `tile.jpg` — the `gameart.jpg` from your exported zip, renamed.
     It must be a 464×580 JPEG, at most 200 KB.
   - `submission.json` — the small hand-written metadata file:

     ```json
     {
       "slug": "capital-wasteland-overhaul",
       "owner": "your-github-username",
       "version": "1.0.0",
       "summary": "One or two plain sentences for the browse card.",
       "listedAt": "2026-12-18",
       "updatedAt": "2026-12-18"
     }
     ```

     Optional `contentNotes` is a list of short plain notes shown on
     the card, for example `"Contains adult-content mods"` or
     `"Needs all DLC"`.
4. Run the generator and the checker (Node.js, no dependencies):

   ```
   node tools/generate.mjs
   node tools/validate.mjs
   ```

   The generator writes `index.json` and your `detail.json`. Never
   hand-edit those two; CI regenerates them and fails the pull request
   if they differ.
5. Open the pull request. The checker runs automatically, including
   for first-time contributors. It gates safety and format only;
   whether the collection works is your responsibility.

Maintainers: the release zip is generated deterministically from the
listing, so its hash is already recorded in the index before the
release exists. See [docs/MAINTAINER.md](docs/MAINTAINER.md) for the
release step.

## Updating a collection

Same slug, new version. Replace `collection.json` (and `tile.jpg` if
the art changed), bump `version` and `updatedAt` in `submission.json`,
regenerate, validate, and open a pull request. Users' installed copies
stay connected to the listing through the slug.

## What gets rejected

- Anything in the zip beyond `collection.json` and art — mod files,
  converted output, executables, scripts, nested folders.
- The base mod, the Prerequisites collection, or any prerequisite mod
  carried inside the collection.
- Malformed mod sources: Nexus entries without a real mod id, exact
  version policy without a file id, plain-http links, link shorteners,
  or links hiding their destination.
- Markup or script in text fields. Cards render text as text.
- Art that is not a 464×580 JPEG within the size cap.
- A collection that does not do what its description claims, duplicates
  an existing listing without a reason, or redistributes other people's
  work instead of pointing at it.

Adult or external-source mods inside a collection are the creator's
business, same as any collection today. The registry does not filter
content beyond the safety and rights rules above; if a listing needs a
content note, the card carries one.

## Ownership

Your collection — its name, description, art, and curation — remains
yours. Listing it here grants permission to host the manifest and art
in this repository and the collection zip as a release asset, so the
extension can show and download it. Ask for removal at any time and the
listing comes down; copies already installed by users are theirs and
are not touched.
