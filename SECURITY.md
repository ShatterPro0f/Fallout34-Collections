# Security

This repository is a public catalogue: a list of collections, card
pictures, and small collection files (a manifest plus art). Nothing
here is code that runs on a user's machine, and the Fallout 34 Support
extension verifies every downloaded collection zip against the SHA-256
fingerprint recorded in `index.json` before importing it.

## Reporting a problem

Please report security problems privately through GitHub's private
vulnerability reporting for this repository (**Security** tab →
**Report a vulnerability**) instead of opening a public issue. That
covers, for example:

- a listed collection whose zip does not match its recorded hash,
- a listing that smuggles mod files, executables, or scripts past the
  checker,
- a way to make the checker or the generated catalogue lie about a
  collection,
- anything that could make the extension download or import something
  other than the listed collection.

## What we promise

- Every submission is checked automatically before it is listed. The
  checker treats submitted files as data to inspect, never as code to
  run, and the checking workflow runs with read-only permissions.
  Listing does not verify that a collection works or that its
  description is accurate; that is the creator's responsibility.
- A bad listing is removed by merging a removal change; the next
  catalogue refresh drops the card. Collections already installed on a
  user's machine are never reached into or altered.
- The extension ships with no GitHub token and needs no account to
  browse or install. There is no secret in this repository to leak.

## Out of scope

Mods inside a collection download from Nexus Mods or the creator's
chosen source, through Vortex's normal flow. Problems with a mod
itself belong with that mod's author and host. Fallout 34 itself is
Cobalt Mods' work; this repository only lists collections for it.
