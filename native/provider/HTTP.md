# HTTP transport footprint

Keep libcurl for the current probe. For a smaller distribution, benchmark a minimal HTTP-only libcurl build with Unix sockets and the header API first. It preserves the existing framing and cancellation code. Compare a Blood transport if removing the C dependency is worth the additional implementation and testing.

## Measured baseline

On Debian 13 Linux x86-64, `python3 footprint.py /tmp/lando-provider/milestone` reported 444,856 bytes for the release probe and 22,934,112 bytes including 33 resolved shared files. `readelf -d` showed two direct dependencies, libc and libcurl. Subtracting libc and the loader leaves 20,268,368 bytes in libcurl and its other dependencies. These are file sizes. Shared files may already be installed, and neither resident memory nor cold latency follows from their sum.

| Local alternative | Evidence and tradeoff |
| --- | --- |
| System libcurl | The default library alone is 983,720 bytes. Its full dependency tree including libc and loader is 22,489,256 bytes. The GnuTLS variant totals 22,814,296 bytes. Switching variants offers no size gain here. |
| Blood 0.0.26 | `blood show std.sys.Unix.Live` confirms Unix sockets. `std.sys.Poll` accepts integer descriptors and timeouts. `std.os.unix_connect_nonblocking` closes on failure, including backlog pressure, so handle transient failures within the deadline. `blood guide packages` lists HTTP/1.1 in the separate `http` package. Verify its parser can consume caller-supplied bytes before adding it. |
| System libhttp_parser or libevent | Shared files are 42,928 and 350,608 bytes respectively, each resolving only libc and the loader. Neither development header is installed here. A parser alone still needs socket handling, cancellation and response limits. |

No alternative was built or timed. Measure release size, dependency closure and cold latency with the same fixtures before switching.

## Acceptance for a replacement

Keep the explicit Unix socket, GET route allowlist and no proxy, redirects or network fallback. Preserve the 5-second per-attempt deadline through partial transfers, cancellation by pipe data or EOF, and cleanup on all exits. Validate fragmented headers, interim responses, chunked bodies, Content-Length, close-delimited bodies and truncation. Cap headers and the 4 MiB response independently. Use only final response version headers for the single Docker retry. Run `./test.sh` and `./reference.sh` against synthetic peers, adding framing cases absent from those suites.
