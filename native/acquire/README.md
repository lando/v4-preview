# Build input acquisition

`Dep { name: "acquire", caps: [], allow_ffi: true }`. Use one lease per
snapshot, held through the last read or build. The caller supplies the two
resolved Lando user roots, not paths with `sources` or `operation-locks`
appended. Live wiring: `provide { std.sys.Host, fetch.Native,
fetch.Downloader.Live, acquire.Sources.Live }`.

```blood
pub struct Store { pub user_cache_root: str, pub user_data_root: str }
pub struct Input {
    pub store: Store
    pub url: str
    pub sha256: str
    pub trust: fetch.Trust = fetch.Trust {}
    pub control: fetch.Control = fetch.Control { headers_ms: 120_000 }
    pub offline: bool = false
}
pub service Sources {
    fn file(input: Input) -> Snapshot fails { Failure }
    fn file_observed(input: Input, history: view std.cell.Cell<fetch.RetryHistory>) -> Snapshot fails { Failure }
    fn archive(input: Input) -> Snapshot fails { Failure }
    fn exact_npm(input: ExactNpm) -> Snapshot fails { Failure }
    fn git(input: Git) -> Snapshot fails { Failure }
    fn release(move snapshot: Snapshot)
}
```

`Snapshot` is linear. `snapshot.id` is the source SHA-256 or Git commit,
`snapshot.root` is the extracted tree directory,
`snapshot.path` is its `file` child for a single file or the root itself for
an archive, and `snapshot.tree_digest` is the source-tree SHA-256. Neither
the destination inside a build context nor executable mode belongs to this
cache. Use `defer acquire.Sources.release(move snapshot)` immediately after
acquisition. The provider's current `plan.ServiceBuildAcquisition` has File,
Git and Npm variants, not Archive. Archive is a separate source operation.

`file/<sha256>` (format 1) and `archive/<sha256>` (format 2) share the
TypeScript store's `entry.json`, `tree`, lock and `.leases` layout. Both
require an HTTPS locator and a pin. Native opens always recompute the tree
digest and check link containment; file opens also recheck the pin. A bad
entry is a miss offline. Online replacement leaves `.replaced-*` for the
reference GC. A lease protects against GC, not edits by another process.

Archives are tar or gzip tar, including extended PAX and GNU names. The
compressed and expanded sizes are each capped at 2 GiB. Gzip expands into a
private staging file; extraction copies 64 KiB at a time. Each extended
metadata record is limited to 1 MiB. Absolute names, colon components, hard links, special files and
cyclic or escaping links are refused. Run `python3 -B -m acquire.interop`
from `native` with Bun dependencies installed to exercise both cache
directions and reference GC with a held and a released native lease.

`ExactNpm { store, name, version }` defaults to `https://registry.npmjs.org/`.
Supply `registry` for a different HTTPS registry. The index key includes
the registry URL, package name and exact version. Native checks the first
supported SHA SRI token at position zero, or the legacy SHA-1 `shasum`
when that token is unusable. `integrity: .Some(Integrity { algorithm:
.Sha512, hex, file: .Some("bin/tool") })` also pins a regular file below
`package/`; omit `file` to pin the tarball. SHA-224/256/384/512 authored
pins are checked on cold and warm opens. Limits are 32 MiB for metadata
and pinned files and 256 MiB for compressed npm packages. This operation
does not read `.npmrc`, use host credentials or resolve ranges or tags.

`Git { store, url, reference }` fetches anonymous smart HTTPS. `reference`
defaults to HEAD. A full SHA-1 commit opens offline; branches and tags are
resolved against the server, with tags preferred on collisions. Ref indexes
are written for the reference store, not used to silently select stale code.
The client requests shallow v0 packs where available, checks the pack hash
and computes each object's Git id before walking the requested commit's tree.
It does not run Git, hooks, filters or submodule fetches. Gitlinks become
empty directories. The response stays in memory; expanded objects go to
a private staging file. Inflation and delta application need memory for the
current object and its base. Limits: 32 MiB advertisement, 256 MiB response, 512 MiB
expanded objects, 250,000 objects and 128 tree levels. Forward delta bases,
thin packs and non-UTF-8 paths are unsupported. SSH and HTTPS authentication
challenges require separate host approval and transport, not yet wired.
The loopback tests use host Git only to serve a disposable repository and
to exercise the TypeScript reference checkout.
