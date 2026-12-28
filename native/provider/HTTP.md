# HTTP transport footprint

Blood 0.0.26 can run the provider's Docker info request over a Unix socket with only libc and the loader. The experimental executable grew by 212,960 bytes, while its total resolved file size fell by 20,055,408 bytes. Keep libcurl for normal requests. This experiment accepts exactly one synthetic HTTP response shape.

## Reproduce

Run `./measure-http.sh` in `native/provider`. The measurements below used commit `9c25d6c68`, Debian 13 Linux x86-64, Blood 0.0.26, Clang 19.1.7, libcurl 8.14.1 with development headers and Python 3.12.14. The script checks the Blood version and uses frozen release builds. It needs no downloads or engine.

The script builds the current probe and a disposable copy. In the copy, it replaces the external transport service with a Blood layer using `std.sys.Unix` and `std.sys.Net`. Each executable connects to the same private temporary Unix socket. The test checks the GET request line, exact projected JSON, stderr and exit status. Both reject a response truncated by one byte. The temporary workspace, executables and socket are removed on exit.

## Two consecutive runs

| Transport | Executable bytes | Resolved shared files | Total bytes | Median ms | p95 ms |
| --- | ---: | ---: | ---: | ---: | ---: |
| System libcurl | 444,856 | 33 | 22,934,112 | 9.619 / 11.685 | 22.385 / 21.438 |
| Blood fixed frame | 657,816 | 2 | 2,878,704 | 2.190 / 2.476 | 4.616 / 6.639 |

Each run alternates launch order, discards six warmups per executable and times 50 fresh processes each. Timing starts before process creation and includes the local peer, reading output and waiting for exit. Filesystem caches stay warm. The p95 is the 48th sorted observation. These numbers describe this machine and one probe invocation. The full Lando CLI and cold disk startup remain unmeasured.

`footprint.py` sums file sizes once per resolved path, including libc and the loader. Existing system files may cost no additional installation space. The totals do not measure resident memory or later dynamic loads.

## Limits

The temporary layer permits only the generated socket path and `GET /v1.43/info`. It waits for EOF, reads at most 256 bytes and accepts a fixed HTTP 200 header followed by exactly 26 body bytes. There is no general HTTP parser, version negotiation, cancellation, or in-process deadline. The Python harness bounds waits externally. No production code uses this layer.

| Local alternative | Evidence and tradeoff |
| --- | --- |
| System libcurl | The default library alone is 983,720 bytes. Its full dependency tree including libc and loader is 22,489,256 bytes. The GnuTLS variant totals 22,814,296 bytes. Switching variants offers no size gain here. |
| Blood 0.0.26 | `blood show std.sys.Unix.Live` confirms Unix sockets. `std.sys.Poll` accepts integer descriptors and timeouts. `std.os.unix_connect_nonblocking` closes on failure, including backlog pressure, so handle transient failures within the deadline. `blood guide packages` lists HTTP/1.1 in the separate `http` package. Verify its parser can consume caller-supplied bytes before adding it. |
| System libhttp_parser or libevent | Shared files are 42,928 and 350,608 bytes respectively, each resolving only libc and the loader. Neither development header is installed here. A parser alone still needs socket handling, cancellation and response limits. |

## Acceptance for a replacement

Keep the explicit Unix socket, GET route allowlist and no proxy, redirects or network fallback. Preserve the 5-second per-attempt deadline through partial transfers, cancellation by pipe data or EOF, and cleanup on all exits. Validate fragmented headers, interim responses, chunked bodies, Content-Length, close-delimited bodies and truncation. Cap headers and the 4 MiB response independently. Use only final response version headers for the single Docker retry. Run `./test.sh` and `./reference.sh` against synthetic peers, adding framing cases absent from those suites.
