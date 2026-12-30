# Docker info transport for Linux

This alternate link target implements the existing provider transport ABI for
exactly two request targets, `GET /v1.43/info` and `GET /v1.44/info`. The caller
supplies the admitted absolute Unix socket and owns the cancellation pipe.
No endpoint discovery runs here. The adapter rejects callers that request
inspection, discovery, Podman routes, or any other HTTP target. Keep the
curl-backed package for the existing standalone probe.

The adapter uses nonblocking AF_UNIX sockets and a fixed HTTP/1.1 request.
The original doctorread budget and Docker negotiation rules apply. Polling
checks the same monotonic deadline through connect, partial writes and reads.
The connection closes after one response or failure. The shared llhttp parser
enforces framing and caps bodies at 4 MiB and framing at 64 KiB. Only the two
version headers leave the transport alongside the decoded response body.
The doctorread projection retains the existing redaction and typed diagnostics.
Explicitly framed messages finish as soon as the parser reaches the declared
boundary. Additional bytes in the same read cause refusal, and subsequent
bytes on the closing connection are discarded. Close-delimited bodies require
EOF within the same deadline.

Provide the pinned [llhttp 9.5.0 release archive](https://codeload.github.com/nodejs/llhttp/tar.gz/refs/tags/release/v9.5.0)
to the stage command. The stager verifies the archive SHA-256 before copying
the specified C sources, header and MIT notice. It performs no download.
Retain `LICENSE-MIT` with any distributed executable containing the parser.

```sh
python3 native/provider/unix/stage.py /absolute/llhttp95.tgz /absolute/new-provider-dir
bash native/provider/reference.sh --unix-info /absolute/llhttp95.tgz
```

Use the staged package in place of the curl-linked `provider` package in a
reviewed doctor-only workspace, with the existing `doctorread` and `selection`
packages. The alternate package bundles the parser as compiled C and links the
system C runtime. The reference harness checks the x64 ELF dependencies and
executes the existing Blood doctor caller against private Unix peers. ARM64
qualification here covers C object compilation. Full Blood link, deployment
compatibility and execution still require the ARM64 product toolchain and
runner. Root dispatch, package staging and license installation are separate
integration work.
