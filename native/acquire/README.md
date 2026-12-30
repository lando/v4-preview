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
    fn archive(input: Input) -> Snapshot fails { Failure }
    fn release(move snapshot: Snapshot)
}
```

`Snapshot` is linear. `snapshot.root` is the extracted tree directory,
`snapshot.path` is its `file` child for a single file or the root itself for
an archive, and `snapshot.tree_digest` is the source-tree SHA-256. Neither
the destination inside a build context nor executable mode belongs to this
cache. Use `defer acquire.Sources.release(move snapshot)` immediately after
acquisition. The provider's current `plan.ServiceBuildAcquisition` has File,
Git and Npm variants, not Archive. Archive is a separate source operation.
