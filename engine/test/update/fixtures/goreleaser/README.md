# Sigstore verification fixture

`checksums.txt` and `checksums.txt.sigstore.json` come from the
[GoReleaser v2.20.7 release](https://github.com/goreleaser/goreleaser/releases/tag/v2.20.7).
Keep the exact bytes of `checksums.txt`: the bundle signs those bytes.
The GoReleaser workflow identity is trusted only in the verification test.
