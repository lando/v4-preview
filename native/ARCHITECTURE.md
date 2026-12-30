# Native Lando architecture

The native executable replaces the TypeScript CLI. It is done when representative
real applications and plugins run on it with no TypeScript or Bun runtime. Scores
on synthetic cases are diagnostics, never the goal.

## Pipeline and seams

```
argv ─ cli ─┬─ landofile ─(1) Document ─ planner ─(2) AppPlan ─ ops ─(3) engine requests ─ provider
            └─ state · router · sdk                              └─ events, results ─ ui
```

Each numbered seam has a reference oracle, so owners on either side work
independently and compare exact values.

| Seam | Value | Oracle |
|---|---|---|
| 1 | Resolved Landofile document | `document` from `acceptance/oracle/plan.ts` |
| 2 | `AppPlan`, the shape of `dist/schemas/app-plan.json` | `plan` from the same script, provider-free |
| 3 | Engine HTTP requests and their order | `acceptance/oracle/tap.py` between the reference CLI and a disposable engine |
| 4 | stdout, stderr, exit status, files, modes | the compiled reference CLI |

`plan.ts` runs in a bootstrapped checkout: `bun native/acceptance/oracle/plan.ts APP_DIR`.
Compare after replacing only host roots, `resolvedAt` and certificate digests.
Name every other difference as a defect or a deliberate decision.

## Packages

| Package | Owns | Host access |
|---|---|---|
| `plan` | `AppPlan` types and JSON codec. Everyone depends on it, it depends on nothing | none |
| `landofile` (from `config`) | Discovery, layers, YAML, expressions, includes, validation, provenance | `Fs` through one loader service |
| `planner` (from `app`) | Document, host facts, capabilities and config to `AppPlan`. Service types and features | file reads through one service |
| `engineapi` | HTTP/1.1 over Unix sockets and named pipes: buffered, streamed, upload and upgraded exec | sockets |
| `fetch` | HTTP(S) egress and verified downloads. Static Mbed TLS 4.1 LTS and llhttp, no host executable | sockets, system trust roots, files |
| `acquire` | Verified source snapshots, cache entries and leases for build inputs and includes | `fetch`, files, locks |
| `provider` | Plan lowering, apply, stop, remove, exec, logs, build, pull, ownership. Docker and Podman dialects | `engineapi` |
| `state` | Lando roots, installation config, atomic versioned stores, locks, app registry, applied plans | `Fs` |
| `router` | Global app, Traefik configuration, certificate authority and leaves, host proxy, socket-helper ownership and apply-time revalidation | `state`, `provider`, host port and unit observations |
| `events` | The typed event stream: `Event`, the `Sink` service every package emits through, and `Tree` for task trees | `Clock` |
| `ops` | Lifecycle operations over the services above. Emits typed events, returns typed results | services only |
| `sdk` | Plugin contract, discovery, trust, isolated execution, contributions | worker process |
| `ui` | Envelopes, NDJSON frames, the event consumers, tables, prompts, redaction | `Stdio`, `Tty` |
| `cli` | One command table: argv to typed options to an `ops` call to a rendered result | wiring only |

An owner may split a package. Two packages never implement one concern: replacing
code means moving its callers and deleting the old path in the same change.

## Rules

1. **Accept what the reference accepts.** No exact-argv matches, fixture paths,
   environment-name allowlists or "narrow profile" routes in production code. If
   an input is guarded because a feature is missing, implement the feature.
2. **Refuse precisely.** An unported feature fails with a tagged error naming the
   feature and the input that needs it, before any mutation. It never guesses.
3. **Port behavior, not structure.** Read the reference source and its tests, then
   write the smallest idiomatic Blood that produces the same observable result.
4. **Mutation needs ownership proof.** Create, replace, stop and remove act only on
   resources whose labels match this data root and app. Port the reference's
   ownership, volume and lock rules with their tests before wiring a mutation.
5. **Secrets register before output.** Anything resolved from an environment,
   secret store or credential reaches output only through `ui` redaction.
6. **Errors are typed.** Each package has its own failure enum. `cli` maps it to the
   reference's `_tag`, message, remediation and exit status.
7. **Effects are services.** Pure code has empty capabilities. Tests supply layers.
8. **Generate tables, write logic.** Derive catalogs, schemas and version tables from
   reference data with a checked-in generator. Never paste a rendered result that
   the code should compute.
9. **No new shared-library dependency** beyond libc and each platform's system
   libraries without an entry here. Size, startup and memory are product features.
   Managed runtime downloads go through `fetch.Downloader` with pinned
   SHA-256 verification, and runtime archives extract in-process through
   `acquire.Sources.archive` into a private staging directory. No host `curl`
   or `tar` subprocess is used by setup.

## Events and progress

A command tells its reader what it is doing through one stream. `ops`, `provider`,
`global`, scratch, builds and `cli` all emit through the service `events.Sink`:

```blood
pub service Sink { fn emit(event: Event) -> () }
```

- **Typed at the source.** `events.Event` has one variant per event of the
  reference's public stream. The wire name and the payload's key order come from
  the variant (`Event.tag`, `Event.payload`), the plain line from `Event.line`.
  A call site never spells an event name. A new event is a new variant.
- **Task trees go through `events.Tree`.** It ports the reference's tree
  controller: it prefixes child ids, measures durations, settles a child and the
  tree at most once, and counts, so a closing event always agrees with its children.
- **One consumer per output mode**, chosen once in the CLI dispatch from
  `ui.Policy.route`: line narration and the live tree on stderr, the verbose and
  JSON dumps, and NDJSON frames on stdout. Emitters do not know the mode.
- **One redaction.** A consumer writes a payload only through `ui.Redactor`
  (`Redactor.event` for a frame), with the invocation's tokens and every value a
  secret store returned so far. Nothing else writes an event.
- **Emitting cannot change an outcome.** `emit` has no failure row. It stamps the
  event and hands it to the consumer. A consumer that cannot write (closed
  stderr, a reader that fell behind) drops the event and counts it; the count
  becomes the `LANDO_EVENT_FRAMES_DROPPED` warning of the result.
- **Order is emission order.** Events reach the reader in the order `emit` was
  called. Operations run their services one after another, so where the
  reference starts services concurrently and its order varies between runs,
  native always produces the same one of the reference's orders: plan order for
  what is announced, dependency order for what is done.

Designs weighed:

1. *Events as part of the result* (`Completed<T>` grows an event list that the
   CLI prints at the end, as `warnings` do). Needs no service, but nothing
   appears while a start runs for 20 seconds, and a failure path loses its
   events unless every failure type carries them too. Rejected.
2. *Each package its own narrow progress service* (`provider_runtime.ImageProgress`
   was one), adapted to output in the CLI. Each owner stays independent, but
   the stream's order and the redaction would be assembled in the CLI from
   several services, and every new producer adds a service to every `needs`
   row between it and `main`. Rejected; `ImageProgress` is gone.
3. *One sink service carrying one closed event type* (chosen). One `needs`
   entry, one place that orders, stamps, redacts and writes. The cost is that
   every producer depends on the `events` package, which depends only on `plan`.

Inside design 3 the consumer may write on the emitting thread or behind a
bounded queue. The interface is the same for both.

## Evidence

Track the furthest stage each bundled recipe has reached: document equal, plan
equal, requests equal, live lifecycle. Live runs use a disposable engine created
from an isolated home, never an engine found on the host:

```sh
env -i HOME="$lab" PATH=/usr/bin:/bin XDG_RUNTIME_DIR="$XDG_RUNTIME_DIR" LANDO_TELEMETRY=0 \
  "$reference" setup --provider=lando --skip-install-ca --skip-proxy \
  --skip-shell-integration --no-interactive --yes
```

The historical gate stays pinned to `48d4e9187` and unmodified. New behavior is
qualified against a reference built from the last `main` merged here.
