# Outbound HTTP

Add `Dep { name: "fetch", caps: [], allow_ffi: true }`. The binary providing
the live layers needs `ffi: Ffi {}` or its existing FFI declaration. Setup needs only
`needs { fetch.Downloader }` and can supply a test layer. The binary wires
`provide { std.sys.Host, fetch.Native, fetch.Downloader.Live }`.

```blood
let receipt = fetch.Downloader.download(fetch.Download {
    url, directory, filename, sha256, retry: true,
})?
```

`failure: fetch.Failure` never contains request text. SHA-256 is lowercase
hex. `deadline_ms` is a relative total budget (0 means none). A nonnegative
`cancel_fd` is the caller-owned readable side of a pipe or socketpair.
`Trust.ca_certs` lists PEM paths, supplemented by `LANDO_TLS_CA_CERTS`.
`trust_host: false` means custom roots only, never skip verification.
`Trust.crls` accepts local PEM revocation list paths; no lists are downloaded.
Verification checks every presented chain against configured revocations.
`proxy: .None` reads the environment; `.Some(Proxy {})` is explicitly direct.

`fetch.stream` calls the sink first with response headers and zero bytes,
then with decoded body chunks. Only a successful return proves completion.
Use `Method.Post` for bytes or `Method.PostFile` for bounded reads from a
regular file. File redirects that retain the body require the same origin
and unchanged file identity. Decoding supports identity, gzip and
zstd; other or stacked codings fail with `Encoding`. Proxy URLs must use
HTTP, including the CONNECT proxy for HTTPS. `Request.connection_target`
dials a specific address directly, preserving Host, SNI and verification
against the URL host. It survives same-origin redirects only. DNS, socket
waits and download backoff observe cancellation and deadlines. A cancelled
system lookup releases its own storage when it returns; at most 32 lookups
can run concurrently, including abandoned calls.

## Release manifest verification

`lando update` must refuse until signed native manifests are published
(#4388) and an offline verifier can enforce `engine/src/update/sigstore.ts`.
Verify the **exact bytes** of `<channel>.json` against its sibling
`.sigstore.json` before parsing the manifest. Accept detached
`messageSignature` only, not DSSE. Embed the public-good trusted root at
build time. Require a valid signing chain, at least one verified CT log,
one trusted timestamp and one transparency log, with the evidence bound
to this signature and certificate. Require the OIDC issuer
`https://token.actions.githubusercontent.com` and a SAN matching
`^https://github[.]com/lando/v4-preview/[.]github/workflows/release[.]yml@refs/tags/.+$`.
Neither host TLS trust nor a checksum from an unauthenticated manifest
proves release provenance. Never invoke a host verifier or refresh trust
over the network.

Mbed TLS already supplies DER parsing (`mbedtls_x509_crt_parse_der`),
chain checks (`mbedtls_x509_crt_verify`), hashing (`psa_hash_compute`) and
public-key signature verification (`mbedtls_pk_verify`). The verifier still
needs Sigstore bundle decoding, historical validity checks, issuer and
SAN policy, SCT verification, and Rekor entry, inclusion and checkpoint
checks. Budget roughly 50,000–150,000 additional stripped bytes if reusing
the linked primitives, **an estimate**, not a measured verifier. The current
compact trust root alone is 5,747 bytes; the repository's detached test
bundle is 10,645 bytes on the wire. Measure the linked delta on each target.
Only a verified manifest may supply the expected binary byte count and
SHA-256 to `Downloader`; enforce both before replacement.

## Router contract

`needs { fetch.CertificateCrypto }`, wired with
`provide { fetch.Native, fetch.CertificateCrypto.Live }`. The following names
are in `fetch`. The router owns CA location, renewal, subject and time policy.
Times are Unix epoch milliseconds. All PEM values are text, with the leaf
first in a chain. No paths, persistent handles or key storage.

```blood
pub struct CertificateSpec { pub cn: str, pub sans: Vec<str> }
pub struct CertificateMaterial { pub certificate: str, pub private_key: str }
pub struct RootSubject { pub common_name: str, pub organizational_unit: str }
pub struct CertInfo {
    pub not_before_ms: i64
    pub not_after_ms: i64
    pub san_dns: Vec<str>
    pub san_ip: Vec<str>
    pub subject_cn: str
    pub subject: str
    pub issuer: str
    pub is_ca: bool
    pub key_usage: u32
}
pub service CertificateCrypto {
    fn inspect(certificate: str) -> CertInfo fails { CryptoError }
    fn key_matches(certificate: str, private_key: str) -> bool
    fn verify_at(certificate: str, root: str, now_ms: i64) -> bool
    fn generate_rsa(bits: u32) -> str fails { CryptoError }
    fn issue_leaf(root_certificate: str, root_private_key: str, spec: CertificateSpec,
        organizational_unit: str, not_before_ms: i64, not_after_ms: i64)
        -> CertificateMaterial fails { CryptoError }
    fn create_root(subject: RootSubject, not_before_ms: i64, not_after_ms: i64)
        -> CertificateMaterial fails { CryptoError }
}
```

`key_usage` is the X.509 bit mask (digital signature `0x80`, key encipherment
`0x20`, cert signing `0x04`). `CryptoError` has no input-bearing payload.
Pass the same `now_ms` to `verify_at` that the router uses for currency.

## TLS choice

Use static **Mbed TLS 4.1.2** on Linux, Darwin and Windows (x64 and arm64).
[Upstream](https://github.com/Mbed-TLS/mbedtls/blob/mbedtls-4.1.2/BRANCHES.md)
maintains 4.1 through March 2029 versus March 2027 for 3.6. The release
includes TF-PSA-Crypto, an Apache-2.0 license option and a
[security process](https://github.com/Mbed-TLS/mbedtls/blob/mbedtls-4.1.2/SECURITY.md).
One client supports TLS 1.2 and 1.3, required chain and hostname verification,
SNI and HTTP/1.1 ALPN. The 0.0.26 `blood guide packages` warning rules out
Blood TLS and crypto. Use `std.sys.TlsRoots` for the system root data, not
Blood for verification.

Schannel and Network.framework would avoid most of the linked TLS bytes,
apply platform trust policy directly, and receive fixes with the OS. They
would also require two more asynchronous adapters, additional-root policy
and error mappings alongside a Linux stack. WinHTTP would own HTTP as well.
For one consistent transport, accept the static cost and the responsibility
to ship security updates. Importing roots is not equivalent to executing
each OS's trust policy.

Linux x64 spike with Clang 19, `-Os -s -Wl,--gc-sections`, static release
libraries built with function/data sections and pthread support. Empty C
main versus a client whose TLS code runs only with arguments:

| Measurement | Empty | Client |
|---|---:|---:|
| Stripped bytes | 14,368 | 498,856 (+484,488) |
| No-argument launch median / p95, µs | 313 / 407 | 327 / 429 |
| Peak RSS, TLS 1.2 / TLS 1.3 | n/a | 2,312 / 2,324 KiB |

500 interleaved fresh process pairs after ten warmups, measured around
`subprocess.run` on a shared machine. RSS from `/usr/bin/time` for a
100,000,000-byte loopback GET with a scratch CA, ALPN `http/1.1`, one
16 KiB receive buffer, discarding output. These are TLS-only costs, not
the installed CLI or a claim about application startup.

Clang 19 compiled all 114 C translation units in the release CMake library
build for Linux x64 and arm64, Darwin x64 and arm64 (15.0), and Windows x64
and arm64. Foreign objects used Zig's libc headers. Windows used the GNU
target: those headers do not work with the platform driver's MSVC triple.
Only Linux x64 linked and ran. Foreign objects do not qualify a release.

## Integrated size and host trust

Linux x64 Blood 0.0.26 release builds of `lando.main -o dist/lando` in a
disposable copy, with the original CLI retained in all three. Measured
3,629,400 bytes unchanged, 4,954,616 with a reachable `Downloader.download`
call, and 4,986,216 with the certificate service as well (+31,600). The
second measurement includes HTTP, decoding, socket and root discovery
code, not just the TLS library. Only the third binary contained the
certificate writer's date format and subject strings. The ordinary CLI
does not yet wire these consumers.

`std.sys.TlsRoots.system_roots` selects by OS on both x64 and arm64:

* Linux reads a PEM bundle. The pinned runtime includes Debian's
  `/etc/ssl/certs/ca-certificates.crt`, Red Hat's
  `/etc/pki/tls/certs/ca-bundle.crt` and `/etc/pki/ca-trust/extracted/pem/tls-ca-bundle.pem`,
  `/etc/ssl/ca-bundle.pem`, `/etc/pki/tls/cacert.pem`, `/etc/ssl/cert.pem`
  and `/usr/local/share/certs/ca-root-nss.crt`.
* Darwin uses Security.framework trust settings and `SecCertificateCopyData`.
* Windows uses CryptoAPI (`CertOpenStore`, `CertEnumCertificatesInStore`,
  `CertGetEnhancedKeyUsage`).

For DER results, respect the runtime's CA-only filter and apply its denied
certificates to the whole verified chain. Supplemental PEMs never replace
denials. The fetch consumer emitted IR and Clang compiled all shards for
both architectures on each OS (54 per Linux target, 47 per Darwin and
Windows target). The discovery observations above are from those builds;
only Linux x64 was executed.

The release `fetch_probe.main` downloader (system roots plus the local CA)
peaked at 4,436 KiB RSS on both TLS 1.2 and 1.3 in `/usr/bin/time` for
100,000,000 bytes over loopback, including hashing, sync and publication.
From `native`, `python3 -B -m fetch.test` runs the local TLS suite.
`python3 -B -m fetch.interop` additionally compares decoded sizes and
failure tags with the TypeScript downloader on the same loopback peers.
