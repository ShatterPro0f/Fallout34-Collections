# Submitting a collection

Thanks for sharing a collection. This page is the whole process; there
is no hidden second step.

## Before you submit

1. Build the collection in Vortex with the Fallout 34 Wizard and export
   it. The export is a zip holding `collection.json` and `gameart.jpg`.
2. Test the round trip yourself if you can: import the zip into a fresh
   profile and Resume it. A collection that only works on the machine
   that made it helps nobody.
3. Make sure the collection does **not** carry the Fallout 34 base mod
   or the **required** mods from the Prerequisites collection. Those
   are the only exclusions: the required prerequisites are pinned to
   exact versions, and a second copy inside your collection at a
   different version would confuse the system. Recommended and
   optional prerequisite mods are fine to include if your collection
   wants them. The wizard excludes the base mod and required
   prerequisites by default; leave the exclusions on. The automated
   checker rejects listings that carry them.
4. Card art is 464×580 portrait. The Collection Art tab in Vortex
   produces exactly that.

## Submitting: drop in the zip

Open a [Submit a collection](../../issues/new?template=submit-collection.yml)
issue, fill in the form, attach the exported zip, and submit. That is
the whole process. File creation, index generation, checking,
validation, the release, and publishing all happen automatically on
our side — nothing runs on your machine, and there is no pull request
for you to open. If a check fails, the bot comments on your issue
saying exactly why; fix the form or the export and submit again.

Your GitHub account is the listing's owner identity: only that
account can publish updates to your collection ID. Browsing and installing
collections never need a GitHub account; the account is only for
submitting, as the identity and spam-control layer for the shelf.

Your collection's contents are your responsibility: listing does not
verify that it works or that its description is accurate.

## Updating a collection

Same form, same collection ID, higher version, new exported zip. Only the
owning GitHub account can update a listing. Users' installed copies
stay connected to the listing through the collection ID.

## What gets rejected

- Anything in the zip beyond `collection.json` and art — mod files,
  converted output, executables, scripts, nested folders.
- The Fallout 34 base mod or a required Prerequisites mod carried
  inside the collection. (Recommended and optional prerequisite mods
  are allowed.)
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
