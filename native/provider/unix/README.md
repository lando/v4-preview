# Bounded local provider transport for Linux

This alternate link implements the existing provider transport ABI for
Docker diagnostics and scoped Docker and Podman app reads. The caller
supplies the admitted absolute Unix socket and owns cancellation and endpoint
selection. Docker API 1.43 and 1.44 allow `GET /info`. The budgeted Podman
v6.0.0 path allows `GET /libpod/info`. Both allow the exact scoped
`GET /containers/json?all=true&filters=...` request with its encoded app label
and `GET /containers/<full lowercase ID>/json`. Requests for an unfiltered
list, alternate filters or routes are refused. The curl-backed standalone
probe supports a wider set of provider operations.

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
reviewed workspace, with the existing `doctorread` and `selection`
packages. The alternate package bundles the parser as compiled C and links the
system C runtime. The reference harness checks the x64 ELF dependencies and
executes the existing Blood doctor caller against private Unix peers. ARM64
qualification here covers C object compilation. Full Blood link, deployment
compatibility and execution still require the ARM64 product toolchain and
runner. Root dispatch, package staging and license installation are separate
integration work.


## Root app info binding

`provider.observe_docker_app(engine, scope, target, remaining_ms)` returns
`provider.AppObservation` and takes `provider.Transport`. The host supplies:

- A Docker `provider.Engine` bound to its admitted socket and cancellation
  descriptor, with `.Auto` for normal negotiation.
- `AppScope { app, project_root, data_root, binding }`. Supply the canonical
  absolute project root and optional canonical Lando data root. `.None` means
  the producer is expected to omit the data-root label. An unknown root is
  insufficient evidence. This slice supports ordinary user apps only.
- Set `binding: .ObserveSelected` to observe the admitted Docker endpoint when
  no applied binding is available. The first budgeted info read obtains a
  private fingerprint and the final info read must match it. There is no need
  for a separate doctor invocation or a public fingerprint. The result source
  is `.SelectedEndpoint`.
- Set `binding: .RecordedFingerprint(fingerprint)` only from an independently
  validated applied record for this app, provider, project root and data root.
  Fresh info must match the record before any container reads and again before
  returning. A failure must not fall through to `.ObserveSelected`. The result
  source `.MatchedFingerprint` records that fingerprint comparison. The host owns
  applied-plan provenance and assembly because engine agreement alone does not
  establish which plan produced a container.
- `.None` for an app list or `.Some(AppTarget { service, container_id })`
  for a known service and full recorded container ID.
- A fresh remaining invocation budget of 0–5,000 whole milliseconds.

The narrow name grammar is 1–128 ASCII letters, digits, dots, underscores,
or hyphens, with an alphanumeric first byte. Container IDs and fingerprints
are 64 lowercase hexadecimal characters. The original deadline covers info,
one optional negotiation, scoped list, optional inspect and final info.
Publish the result only after the host revalidates its outer deadline.

The result carries `source` and a `Listed`, `Inspected`, or `Absent`
projection. Listed results carry service names, normalized states and parked
flags. Inspections add supported health and exit fields. Full container IDs
remain internal. An empty list means no rows matched. `Absent` means neither
the requested full ID nor another instance of its service appeared, or that
the exact inspection returned 404. Both cases require a matching final engine
observation. Another observed ID for the requested service fails the read.

The label contract follows the actual TypeScript service producer and ordinary
service ownership reader. App, root and service labels are mandatory. An absent
provider label is supported because the host independently selects Docker.
An explicit contradictory provider, legacy app, owner or data-root label is
refused. Scratch, role and agent-session labels, duplicate keys, duplicate IDs
and duplicate service matches are refused. The adapter does not publish raw
responses, IDs, environment or health logs. Matching fingerprints can miss an
intervening replacement or a copy with the same daemon ID.

The separately compiled internal probe exposes:

```sh
provider docker /absolute/socket app-list APP ROOT FINGERPRINT|observe MS
provider docker /absolute/socket app-inspect APP ROOT FINGERPRINT|observe MS SERVICE FULL_ID
```

The alternate-link test command drives these entries through private peers.
The fixture produces its labels with the compiled upstream service-create label writer.
It checks exact request order and path, negotiated prefix reuse, final identity
refusal, absence, redaction, deadlines and cancellation.

## Rootless Podman app observation

`provider.observe_podman_app(engine, scope, target, remaining_ms)` uses the
same `AppScope`, `AppTarget`, cancellation and shared budget described above.
Pass a Podman engine for a local Unix endpoint independently selected and
admitted by the host. The function accepts `.ObserveSelected` and returns
`.SelectedEndpoint`. A recorded fingerprint gives an identity-verification
failure before connection.

The first and last Libpod info reads each require
`host.security.rootless: true`, a supported server version (6.0.0 or newer),
a nonblank `host.hostname` and a canonical absolute `store.graphRoot`.
These fields must be complete, and the hostname and graph-root pair must
agree across the two reads. The Docker compatibility ID, run root and
endpoint aliases play no part in the comparison. The same tuple can describe
replaced storage. A hostname change interrupts this read even when a host
rename is the cause. Applied state and lifecycle custody require independent
proof. A complete HTTP 200 list can provide an empty result for this scope.
When an exact inspect returns 404, `.Absent` refers to that requested ID
at inspection time. Both cases require the final info check.

The producer normally omits the provider label. If present, it must be
`podman`. The service's project root and data-root label presence and value
must agree with the supplied scope, and inspect must agree on the full ID.
The adapter returns the existing redacted service fields. The pinned
TypeScript service label producer, ownership predicate and Podman identity
functions generate and check the synthetic inputs used with the compiled
probe:

```sh
provider podman /absolute/socket app-list APP ROOT observe MS [DATA_ROOT]
provider podman /absolute/socket app-inspect APP ROOT observe MS SERVICE FULL_ID [DATA_ROOT]
```

The private peer tests check exact paths, order, rejection, shared deadlines,
cancellation and redaction. Live Podman qualification remains open.
