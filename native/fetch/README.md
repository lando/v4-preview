# Outbound HTTP

Add `Dep { name: "fetch", caps: [], allow_ffi: true }`. Setup needs only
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
`proxy: .None` reads the environment; `.Some(Proxy {})` is explicitly direct.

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
