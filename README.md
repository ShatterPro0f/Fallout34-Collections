# Fallout 34 Collections

<p align="center">
  <a href="../../issues/new?template=submit-collection.yml">
    <img src="assets/submit-button.svg" alt="Submit a collection — drop in your exported zip, we do the rest" width="480">
  </a>
</p>

Community collections for **Fallout 34** (by Cobalt Mods), listed for the
[Fallout 34 Support](https://github.com/ShatterPro0f/Fallout34-Vortex-Plugin)
Vortex extension.

This repository is the shelf the extension's Fallout 34 Collections tab
browses: a public list of collections, their card pictures, and small
collection files. It is data, not code — nothing here runs on your
machine.

## The promises

- **No contact before consent.** The extension does not talk to GitHub at
  all until you read a plain disclosure in Vortex and click Approve.
  Refusing leaves browsing switched off, and importing a collection zip
  by hand keeps working.
- **No GitHub sign-in for browsing or installing, ever.** Approving
  browsing is not signing in, creates no account, and asks for no
  credentials. Reading this catalogue and installing collections from it
  work with no GitHub account at all. A GitHub sign-in exists for exactly
  one optional extra — publishing your own collection from the Workshop
  tab — and only after you explicitly choose it there. Anyone who would
  rather not sign in through the extension can submit manually in their
  own browser instead.
- **Nothing runs.** A collection file is a list and instructions: which
  mods, from where, in what order. The mods themselves still download
  from Nexus Mods or the source the creator chose, through Vortex's
  normal flow. No mod files, no converted output, and no executables are
  hosted here.
- **Creators own their collections.** Listing is not endorsement or
  verification. Whether a collection works and whether its description
  is accurate are the creator's responsibility alone; collection
  contents are outside this registry's purview. Automated checks gate
  safety and format only — manifest and art, no bundled files, honest
  links, no prerequisite leakage. Maintainers keep takedown power for
  abuse, rights, or safety reports.

## How it works

- [`index.json`](index.json) holds the card information for every listed
  collection. The extension downloads it once, caches it, and renders
  the browse cards from it.
- Each collection lives in `collections/<collection-id>/` with its manifest
  (`collection.json`), card picture (`tile.jpg`, 464×580), submission
  metadata (`submission.json`), and a generated `detail.json` holding
  the full mod list for the in-Vortex detail view.
- The installable collection zip is attached to a GitHub Release, one
  release per collection version. The index records the zip's SHA-256
  fingerprint; the extension verifies the download against it before
  importing, so a swapped or corrupted file is caught.
- `index.json` and every `detail.json` are **generated** from the
  listing source files by `tools/generate.mjs`. Nobody hand-edits them;
  the checker in CI fails a pull request where they do not match.

## Submitting a collection

Build and export your collection in Vortex first (Collections Workshop →
Fallout 34 Wizard → Export). Then either:

Open a [Submit a collection](../../issues/new?template=submit-collection.yml)
issue, fill in the form, attach the exported zip, and submit. That is
the whole process: file creation, index generation, checking,
validation, and publishing happen automatically on our side. Nothing
runs on the creator's machine and there is no pull request to open.
Uploading straight from the Workshop tab is planned as the same
zip-only flow with one click. See [CONTRIBUTING.md](CONTRIBUTING.md)
for the full rules.

## Rules for listings

- A collection zip contains a manifest and art only. No mod files, no
  converted output, no executables, no scripts. This repository lists
  pointers to other people's work; it does not redistribute it.
- Collections must not carry the Fallout 34 base mod, the Fallout 34
  Prerequisites collection, or any prerequisite mod. Every recipient
  installs those first; the checker enforces this.
- Download links inside a collection must be honest https links — no
  link shorteners, no plain http.
- Listing is at maintainer discretion. A listing can be removed at any
  time; removal stops new downloads and never touches collections
  already installed on anyone's machine.

## Repository layout

```
index.json                  Generated card catalogue (do not hand-edit)
collections/<collection-id>/
  submission.json           Hand-written listing metadata
  collection.json           The exported collection manifest
  tile.jpg                  Card picture, 464x580 JPEG
  detail.json               Generated full mod list (do not hand-edit)
schema/                     Exact allowed shapes of the JSON files
tools/
  validate.mjs              The checker CI runs on every pull request
  generate.mjs              Regenerates index.json and detail files
  import-zip.mjs            Turns a submitted zip into a listing folder
  test.mjs                  Checker tests (node --test tools/test.mjs)
docs/
  DESIGN.md                 How the registry works and why
  MAINTAINER.md             Review, release, and security-settings runbook
```

## Status

The registry is being set up. The shelf launches when real collections
are listed and the extension's browsing side ships; until then the
catalogue is intentionally empty rather than padded with placeholders.
