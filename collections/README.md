# Collections

One folder per listed collection, named by its permanent collectionId:

```
collections/<collection-id>/
  submission.json   Hand-written listing metadata (version, summary, dates)
  collection.json   The exported collection manifest, unchanged
  tile.jpg          Card picture, 464x580 JPEG, at most 200 KB
  detail.json       Generated full mod list — do not hand-edit
```

`detail.json` and the top-level `index.json` are generated from the
other three files by `node tools/generate.mjs`. The installable zip is
not stored here; it is generated deterministically from
`collection.json` + `tile.jpg` and attached to a GitHub Release, with
its SHA-256 recorded in the index.

See [CONTRIBUTING.md](../CONTRIBUTING.md) to submit or update a
collection.
