# Native `lando doctor`

This package implements the native `meta:doctor` command. The reference
implementation is the TypeScript CLI under `core/src/cli/commands/doctor*.ts`,
with plugin-contributed checks under `plugins/*/src`. The native package keeps
pure check logic in `checks_*.blood`, host/filesystem/process observation in
`observe_*.blood`, report shaping in `model.blood`/`view.blood`, and text
rendering in `render.blood`.

## Contract

- Section ids and display/collection order are fixed:
  `global-config`, `provider`, `app-listeners`, `database-credentials`,
  `unused-volumes`, `certificate-authority`, `network-trust`, `subsystems`,
  `global-app`, `mcp`, `accelerated-starts`, `lando-roots`,
  `state-compatibility`, `template-consents`, `missing-app-roots`,
  `orphaned-volume-snapshots`, `legacy-snapshot-catalogs`, `filesystem-watch`,
  `debugger-host`, `app-version-constraints`, `deprecations`, `app-config`.
- A check id is `section/name` or `section/name/subject`; duplicate ids receive
  `#2`, `#3`, ... in report order.
- Status/severity pairs are `pass`/`info`, `warn`/`warn`, and `fail`/`error`.
  `doctor-self` failures also carry `name: "doctor-self"` and count toward
  `summary.selfFailed`.
- Completion uses the whole-report summary: any failed check exits `1`,
  otherwise `0`. The JSON envelope's `ok` is false only for doctor self
  failures. Filtering with `--status` or paging with `--limit`/`--after`
  never changes completion.
- JSON always includes every check and skip; `--status`, `--section`, `--limit`,
  and `--after` filter the view. `--limit` accepts 1..1000; `--after` requires
  `--limit` and a valid section-prefixed id. Malformed flag values return
  `MalformedCliFlagValueError`. `--all` affects text layout only (and is implied
  for display by `--status`/`--limit`).
- `--app` enables `app-listeners`, `database-credentials`, `unused-volumes`,
  `app-version-constraints`, and `app-config`; `--deprecations` enables
  `deprecations`. `template-consents` is suppressed by the default section
  table unless explicitly selected by `--section`.
- `--fix` only offers/runs safe automated recovery for degraded subsystems; it
  never silently edits host files. Checks that cannot automate a repair report
  `fixOutcome: skipped-manual` where the reference does.
- This table's **status** column is `implemented` only when the native check
  covers the reference behavior for the engine-free milestone; otherwise it is
  marked `not checked`. A missing check is never reported as healthy.

## Reference check inventory

### global-config and app sections

| id | order | inputs | severity / status | message / context | remediation / command | `--fix` | exit | runs without app | status |
|---|---:|---|---|---|---|---|---|---|---|
| `global-config/global-config` | 1 | Global config load and validation | `info/pass` valid; `error/fail` invalid | Failure: `message`, optional `path`; details encoded `ConfigError` | Error remediation; `lando config validate` | No mutation | fail -> 1 | Yes; always reported | implemented |
| `app-listeners/app-listener/<app>/<service>:<port>` | 2 | `--app`; applied plan, provider status, per-service TCP observation | `info/pass` non-loopback; `warn/warn` absent or loopback-only | `providerId`, `app`, `service`, `port`, `listenerState`, `finding`, `bindings` | Manual listener diagnostic | No | warn only | No | managed and Docker placements implemented |
| `database-credentials/database-credentials/<app>/<service>:<login>` | 3 | `--app`; applied plan database connections and per-login query | `info/pass` accepted; `warn/warn` rejected/missing; unverified skipped | `app`, `service`, `family`, `login`, optional `changedMembers`, `clientMessage`, `finding` | Family/state-specific manual remediation | No | warn only | No | not checked |
| `unused-volumes/unused-volumes/<app>` | 4 | `--app`; app storage inventory | `info/pass` none; `warn/warn` unused; incomplete skipped | `app`, `volumes` | `lando storage:list`; `lando storage:prune` | No | warn only | No | managed and Docker placements with supported plans implemented; legacy adoption not checked |
| `app-version-constraints/app-version-constraint` | 5 | `--app`; discovered Landofile `lando:` ranges and skip env | `info/pass` valid; `error/fail` invalid/unsatisfied; `warn/warn` skipped | `runningVersion`, `skipped`, `declared`, optional `invalid`/`unsatisfied`/`skipEnv`/`loadFailure` | `lando update`, edit range, or `lando app:includes:update` | No | fail -> 1 | No | apps without a constraint implemented; declared ranges not checked |
| `deprecations/deprecation/<kind>:<id>` | 6 | `--deprecations`; deprecation service summary and loaded plugin/app uses | maps notice severity (`error/fail`, `warn/warn`, `info/pass`) | `kind`, `id`, `since`, optional `removeIn`/`replacement`/`docsUrl`, `source`, `count` | Manual notice note | May record authored Mailhog use | fail -> 1; machine formats suppress diagnostics | Yes for plugin/core notices | not checked |
| `app-config/app-config-lint` (clean) or `app-config/<rule>/<file>#<location>` | 7 | `--app`; current Landofile lint/parse/config violations | clean `info/pass`; violation maps `info->pass`, `warning->warn`, `error->fail` | `file`, `location`, `message`, optional `reason`/`line`/`column`/`source`; `details` full violation | Optional suggestion as manual solution | No | fail -> 1 | No | discovery and authored syntax implemented; effective lint not checked |
| `global-config/doctor-self/<subject>` | any | Doctor's own probes, plugin checks, sections | always `error/fail` | `reason` (`failure`/`defect`/`timeout`), `message`, optional `probe`/`failure`; typed `ConfigError` remediation takes precedence | Rerun `--format=json` and report issue, unless typed remediation exists | None | fail -> 1 | Yes | not checked |

### provider section

Rows follow report order: selected provider, provider-lando plugin, provider-docker/
provider-podman plugins, file-sync/ca-mkcert contributions (none), proxy-traefik
plugin, lando3 plugin, then core `exec-umask` and provider-level runtime checks.

| id | order | inputs | severity / status | message / context | remediation / command | `--fix` | exit | runs without app | status |
|---|---:|---|---|---|---|---|---|---|---|
| `provider/selected-provider` | 1 | Resolved selection; status, versions, capabilities, platform | `info/pass`; `warn/warn` orphan PIDs; `fail/error` status probe failure | `platform`, optional `runtimeVersion`, `bundleVersion`, `statusProbe`, `amd64Registration`, `orphanPids`; failure adds `message`, `failure` | Provider remediation; orphans: terminate command | No | fail -> 1 | Yes | implemented |
| `provider/provider-advisory` | 2 | Provider advisories | `warn/warn` | `subject` = code; `message`, advisory context | Optional advisory remediation | No | warn only | Yes | managed provider has none; Docker plaintext-endpoint and Podman `crun` advisories not checked |
| `provider/artifact-refresh` | 3 | StateStore pull-check records for runtime identity | `info/pass`; `warn/warn` overdue | `tracked`, `overdue`; overdue adds `oldestRef`, `oldestAgeDays` | `lando rebuild` | No | warn only | Yes | not checked |
| `provider/plugin-catalog` | 4 | Plugin graph diagnostics, catalog, `disablePlugins` | conflict `warn/warn`; other diagnostic `fail/error`; matched disable `pass/info`; unmatched `warn/warn` | Diagnostics: `tag`, `message`, optional ids/source/winner/loser; disable entries `PluginDisabled`/`UnknownDisabledPlugin` | Diagnostic remediation; fix disable spelling/remove | No | fail -> 1 | Yes | not checked |
| `provider/plugin-catalog-truncated` | 4 | Catalog/graph diagnostics over cap | `warn/warn` | `message` names limit | Fix reported issues and rerun doctor | No | warn only | Yes | not checked |
| `provider/setup-readiness` | after plugin reports | Persisted setup-readiness summary | `info/pass` ready; `warn/warn` not ready | `setupProviderId`, `setupStatus`, `updatedAt`, optional failed step/evidence | Step remediation / `lando setup` | No | warn only | Yes | implemented for an existing setup receipt |
| `provider/runtime-service` | after setup readiness | Managed provider service status and prior setup record | `info/pass` or `warn/warn` stopped/orphans | `runtimeRunning`, `socketReachable`, `ownedServiceProcess`, optional `runtimePid`, `orphanPids`, last recorded fields | Orphan explanation / `kill <pids>` | No | warn only | Yes | managed running and confirmed idle implemented; orphan classification not checked |
| `provider/exec-umask` | after runtime-service; omitted at idle | Runtime version and first running service/container; raw exec probe | `info/pass`; `warn/warn` unprobed/world-writable | `engineVersion`, `execUmask`, `effectiveExecUmask`, `compensating`, `probeStatus` | Compensation diagnostic | No | warn only | Yes if provider running | implemented; world-writable compensation not checked |
| `provider/host-proxy-state` | after exec-umask | Host-proxy state root and worker records | `warn/warn` unreadable/malformed | `workerState`, `statePath`, root `reason`, `errorCode` | Inspect/remove malformed worker state | No | warn only | Yes | malformed worker records implemented; unreadable roots not checked |
| `provider/host-proxy-privacy` / `provider/host-proxy-transport` | after host-proxy state | Worker record, run-directory/socket privacy, active provider probes | `info/pass`; `warn/warn` privacy or reachability | `appId`, `transport`, `endpoint`, `privateRunDirectory`, `reachability`; optional metadata/failure | Restore private directory/socket or restart worker | No | warn only | Yes (per worker) | local Unix workers implemented; legacy, TCP, and bridged workers not checked |
| `provider/runtime-oom` | after host-proxy; omitted at idle | Container-died event payloads | `fail/error` | `containerName`, `image`, `exitCode`, `app`, `service`, `oomKilled`; runtime `oom-killed` | Increase runtime memory, reduce demand, `lando logs` | No | fail -> 1 | Yes | not checked |
| `provider/managed-runtime-socket-path` | provider-lando 1 | Managed provider Linux/WSL, user-data root; path length/chars | `fail/error` invalid; otherwise omitted | `socketPath`, invalid chars or `bytes`/`limit`/`maxDataRootBytes` | Set valid `LANDO_USER_DATA_ROOT` | No | fail -> 1 | Yes | implemented |
| `provider/managed-runtime-dir-base` | provider-lando 2 | Managed Linux, runtime dir candidates | `pass/info` usable; `warn/warn` none | `base`, `privateRuntimeDir`, optional `fallbackFrom` or `reason`/`path`/`mode` | Runtime base remediation | No | warn only | Yes | implemented |
| `provider/managed-runtime-container-cgroups` | provider-lando 3 | Runtime PID/launch state, delegated-scope eligibility, container PIDs | `pass/info`; `warn/warn` | `nextLaunch`, `systemdRun` or `servicePlacement`/`serviceCgroup` | Delegated-scope remediation; may advise poweroff/restart | No | warn only | Yes | implemented |
| `provider/managed-runtime-current` | provider-lando 4 | Managed Linux installed runtime version and health scheduling | `pass/info`; `warn/warn` outdated/unavailable | `installedVersion`, `pinnedVersion`, `nativeHealthScheduling` | `lando setup` | No | warn only | Yes | implemented |
| `provider/wsl-root-mount-propagation` | provider-lando 5 | WSL `/proc/self/mountinfo` | `warn/warn` only when private; omitted otherwise | `platform: wsl`, `rootMountPropagation: private` | `sudo mount --make-rshared /`; persist in `/etc/wsl.conf` | No | warn only | Yes | implemented |
| `provider/docker-endpoint` | provider-docker 1 | Docker provider, platform, env/context endpoint | `info/pass`; `fail/error` unsupported/unreachable | endpoint/source/transport or failure details/reason | Endpoint remediation | No | fail -> 1 | Yes | implemented |
| `provider/docker-iptables-forward-mixed` | provider-docker 2 | Linux legacy/nft FORWARD output | `warn/warn` only mixed legacy DROP/nft rules | `platform`, `legacyPolicy: DROP`, `issue` | Legacy policy ACCEPT / firewall remediation | No | warn only | Yes | not checked |
| `provider/provider-conflict` | provider-podman 1 | Podman provider, state dir, socket conflict detection | `warn/warn`; `preempts: true` | conflict fields, `socketPath`, `providerLandoStatePath` | Error remediation / `lando setup --provider=...` | No | warn only | Yes | not checked |
| `provider/file-sync` | file-sync-mutagen 1 | Mutagen install/Docker CLI status; relevant when `bindMountPerformance === "slow"` | `info/pass` or `warn/warn` | `engineId`, `mutagenVersion`, `expectedVersion`, `clientStatus` | `lando setup` or platform support note | No | warn only | Yes | not checked |
| `provider/proxy-tls` | proxy-traefik 1 | HTTPS route files, default TLS config/cert/key, app cert readiness | `info/pass` or `warn/warn`; omitted without HTTPS apps | `proxyId`, `httpsApps`, `defaultTlsConfig`, `defaultCertificate`, `appsMissingCertificates` | `lando setup`; ensure active CA | No | warn only | Yes | implemented |
| `provider/proxy-loopback-ports` | proxy-traefik 2 | Linux/WSL loopback ports and `rootlessport` holder | `warn/warn` | `host`, `ports`, `holder`; other root adds owner bin/PID | `lando global:stop`; terminate leftover or `lando setup`; peer-root warning never prescribes killing it | No | warn only | Yes | implemented |
| `provider/preferred-host-ports` | proxy-traefik 3 | Preferred ports 80/443, persisted claim, listeners/ownership | `warn/warn` occupied by another process/router | occupancy context (ports, holder identity; peer adds owner bin/data root) | Occupancy-specific or peer-router remediation | No | warn only | Yes | implemented |
| `provider/proxy-advertised-ports` | proxy-traefik 4 | Advertised bind/ports, HTTP probes | `warn/warn` listening unhealthy | `host`, `ports` | `lando global:restart`, then `lando setup` | No | warn only | Yes | implemented |
| `provider/router-file-watcher` | proxy-traefik 5 | Persisted watcher diagnostic | `fail/error` decoded record | `proxyId`, `failureClass`, `watcherHost`, `providerId`, `observedAt`, `detail`, `observation` | Failure-class remediation | No | fail -> 1 | Yes | implemented |
| `provider/legacy-route-files` | proxy-traefik 6 | Dynamic route files | `warn`; severity `warn` for unrecognized, `info` generated | `proxyId`, generated/unrecognized counts/files and truncation flags | `lando setup` for generated; delete/republish for unrecognized | No | warn only | Yes | implemented |
| `provider/router-bind-address` | proxy-traefik 7 | Effective bind and persisted applied fingerprint | `info/pass` loopback/specific; `warn/warn` unspecified/unconfirmed | `bindAddress`, `kind`, optional note/last applied bind | Unspecified advice; `lando start` to confirm | No | warn only | Yes | implemented |
| `provider/socket-proxy-helper` | proxy-traefik 8 | Linux/WSL artifacts, ownership, activity, acquisition | `info/pass` or `warn/warn`; absent/unmarked omitted | `ownership`, optional acquisition/owner root/portHelper | Setup/start/takeover or manual removal | No | warn only | Yes | implemented |
| `provider/loopback-forwarder` | proxy-traefik 9 | macOS LaunchAgents ownership/load/probe | `info/pass` or `warn/warn` | `ownership`, optional portHelper and scheme exit codes | Review plists or `lando setup` | No | warn only | Yes | not checked |
| `provider/lando3-leftovers` | lando3 1 | App context, provider, resource inspector | `warn/warn` hits; otherwise `pass/info` skipped/none/unverified | `project`, `providerId`, volumes/containers, truncation flags | Back up and run Lando 3 `destroy`; no automatic cleanup | No | warn only | No for real inspection; no-app skipped | implemented |
| `provider/lando3-shadow` | lando3 2 | Executable locator and basename | `info/pass`; runtimeStatus distinguishes missing/ambiguous/same/shadow | optional candidate/running path/reason | Put Lando 4 first on PATH | No | warn only | Yes | implemented |

### host, roots, and diagnostic sections

| id | order | inputs | severity / status | message / context | remediation / command | `--fix` | exit | runs without app | status |
|---|---:|---|---|---|---|---|---|---|---|
| `certificate-authority/certs` | 6 | Selected CA root and managed trust stores | `pass/info` all trusted; `warn/warn` untrusted/unknown/unavailable/root/load failure | `subsystem`, `subsystemId`, `ready`, `certsTrusted`; failure adds reason/detail; `details.trustStores` | `lando setup`; per-store remedy | No trust install; untrusted adds `fixOutcome: skipped-manual` | warn only | Yes | implemented |
| `network-trust/network-trust` | 7 | Global config/env CA and outbound proxy policy | `info/pass` or `warn/warn` | CA/proxy boolean fields; failure `failure`, `message`, `remediation` | Warning remediation; `lando setup` | No | warn only | Yes | implemented |
| `subsystems/router` | 8 | Router service/runtime/global-app posture | `info/pass` or `warn/warn`; helper-owned details | Proxy helper context/details | Setup/fix remediation where allowed | May defer automatic setup | warn only | Yes | implemented |
| `subsystems/ssh` | 8 | SSH service, agent posture, provider state | helper `pass`/`warn`; can split into `gpg-agent` | Posture details | Managed/host-agent advice | May recover managed forwarding | warn only | Yes | implemented |
| `subsystems/gpg-agent` | 8 | GPG upstream reachability/export when sidecar skipped | `pass/info` both true; `warn/warn` otherwise | `subsystem`, `upstreamReachable`, `keyringExported` | Restore host GPG agent/keyring export | No | warn only | Yes | implemented |
| `subsystems/host-dns` | 8 | Resolver lookup of doctor probe hostname | `pass/info` or `warn/warn` | `subsystem`, `baseDomain`, `loopback`, `dnsHostname`, `dnsResolved`, optional addresses | Domain-specific resolver instructions | No | warn only | Yes | implemented |
| `subsystems/healthcheck` | 8 | No service healthcheck run | skipped | Skip reason | N/A | None | 0 | Yes | not checked |
| `subsystems/scanner` | 8 | No app endpoints inspected | skipped | Skip reason | N/A | None | 0 | Yes | not checked |
| `global-app/global-app` | 9 | Global app paths/manifests/dist Landofile | `warn/warn` uninstalled/unreadable; `fail/error` read failure | `installed`, paths, contributing plugins, timestamp, read error, services | `lando global:reconcile` or fix permissions | No | fail -> 1 | Yes | implemented |
| `mcp/mcp` | 10 | Allowlist, catalog, canary dispatch/redaction | `info/pass` or `fail/error` | allowlist/catalog/canary fields and errors | Regenerate allowlist or rerun doctor | No | fail -> 1 | Yes | implemented |
| `accelerated-starts/accelerated-start-journal[/subject]` | 11 | StateStore unreadable journals | `warn/warn` | subject, journal path, error tag/message | Journal remediation | No | warn only | Yes | implemented |
| `accelerated-starts/accelerated-start[/subject]` | 11 | StateStore records with existing roots | `warn/warn` | app/root/phase/attempt/provider/engine/journal/sessions/volumes | Record remediation | No | warn only | Yes | implemented |
| `lando-roots/root-owned-entries[/subject]` | 12 | UID/GID, roots, ownership scan/repair plan | `fail/error` found/unfinished; `warn/warn` incomplete; `pass/info` clean/recovered | path/kind/fix outcome/error; incomplete array | Restore ownership then run without sudo | Defers approval-gated repair; non-interactive changes nothing | fail -> 1 | Yes | implemented |
| `lando-roots/git-global-ignore` | 12 | Env, data root, global Git ignore config/rules | `info/pass`; `warn/warn` missing/unsafe; unavailable omitted | inspected/missing/unsafe context | Manual rule or `lando setup` | None | warn only | Yes | implemented |
| `lando-roots/database-admin-seed-root` | 12 | User-data root, host/access policy, env | `info/pass` or `warn/warn` | `path`; warning `reason`, optional `mode` | Policy remediation; never replace existing seed | Defers approval-gated privacy repair | warn only | Yes | implemented |
| `lando-roots/web-report-storage` | 12 | User-cache root, host policy, Windows ACL | `info/pass` or `warn/warn` | `path`; warning `reason`, optional `mode` | Policy storage/privacy remedy | Defers offered repair | warn only | Yes | implemented |
| `state-compatibility/state-compatibility` | 13 | Provider applied-state inventory | `info/pass`; `warn/warn` unavailable/unreadable/newer/truncated | provider/path/reason/version fields | Restore/move unreadable record; fix inventory | None | warn only | Yes | implemented |
| `template-consents/template-consents` | 14 | Consent receipt inventory (section explicitly selected) | `info/pass` or `warn/warn` | `path`, `reason`, optional versions/writer | Receipt error remediation | None | warn only | Yes | implemented |
| `missing-app-roots/missing-app-root-scan[/subject]` | 15 | Provider state inventory/scan | `warn/warn` scan error | `error`, provider subject | Fix scan then rerun doctor | None | warn only | Yes | implemented |
| `missing-app-roots/missing-app-root[/subject]` | 15 | Missing-root inventory, journals, provider resources | `warn/warn` per candidate | root/apps/providers/state/resources/recovery fields | Move app back or `lando apps:gc` | None | warn only | Yes | not checked |
| `missing-app-roots/orphaned-data-root[/subject]` | 15 | Provider containers/networks orphan scan | `warn/warn` per orphan | `provider`, `endpoint`, `containers`, `networks` | Review/approve `lando apps:gc`; keeps named volumes | None | warn only | Yes | not checked |
| `missing-app-roots/orphaned-data-root-scan[/subject]` | 15 | Per-provider orphan scan | `warn/warn` scan error | `error` | Fix scan then rerun | None | warn only | Yes | not checked |
| `missing-app-roots/reclaimable-runtime-storage[/subject]` | 15 | Anonymous volumes/dangling images | `warn/warn` nonzero | counts, report-only volumes, message | `lando apps:gc`, then approval prune | None | warn only | Yes | not checked |
| `orphaned-volume-snapshots/orphaned-volume-snapshots` | 16 | Runtime snapshot GC inventory | `info/pass` none; `warn/warn` items/provider failures | `count`, `size`, optional note/failed | `lando snapshots:gc --prune` or `lando snapshots:gc` | None | warn only | Yes | not checked (unavailable-provider baseline only) |
| `legacy-snapshot-catalogs/legacy-snapshot-catalogs` | 17 | Paths service legacy catalog scan | `info/pass` none; `warn/warn` found/read failure | `count`, `paths` or `error` | Delete unwanted catalog then `lando snapshots:gc` | None | warn only | Yes | implemented |
| `filesystem-watch/filesystem-watch` | 18 | Host platform, temp filesystem, inotify/event delivery | `info/pass`; `fail/error` allocation/delivery/cleanup; `warn/warn` unsupported/timeout | scope/platform/observation/allocation/stage/errno/cleanup/limits | Platform/stage-specific manual diagnosis | None | fail -> 1 | Yes | implemented |
| `debugger-host/debugger-host` | 19 | Platform, optional `debugger.host`, Windows discovery | `info/pass`; `warn/warn` configured discovery failure | subsystem/platform/alias/configured/effective host, reachability, source/failure | Set explicit IDE address, unset setting, or rerun doctor | None | warn only | Yes | implemented |

### Remaining app-gated and deprecation sections

`database-credentials`, `app-version-constraints` and `deprecations` emit
a named `Not checked: ...` skip. `app-config` reports discovery and syntax
failures, but skips effective lint until it can run with project trust and
planner services.

## Reference repair inventory

The command exits according to the final report, not the individual repair's
exit code. A failed warning-only repair does not by itself exit 1. Doctor
does not repair trust stores, network settings, or containers and volumes
named by advisory findings.

| Check | Condition | Reference action after `--fix` | Text / result on success | Failure or declined approval | Native status |
|---|---|---|---|---|---|
| `subsystems/router` | Recoverable stopped router, unhealthy fallback, pending helper cleanup, or missing macOS forwarder | Run router setup for the global app. Route privileged helper changes through the host approval runner, with a terminal answer and no `--yes` | `fixOutcome: recovered`, `fixCommand: router.setup`, `fixExitCode: 0`, new acquisition and live state | Warning with `fixOutcome: failed`, `fixExitCode: 1` and redacted setup error; pending cleanup preserves its warning and avoids duplicate advice | `router.setup` not available |
| `subsystems/ssh` | Managed sidecar not ready, upstream unreachable or delivery unavailable; idle provider is excluded | Run `ssh.setup` without force, then inspect readiness again | `fixOutcome: recovered`, `fixCommand: ssh.setup`, `fixExitCode: 0` | Warning with `fixOutcome: failed`, `fixExitCode: 1` and the setup/probe error. Host-agent mode remains a manual repair | `ssh.setup` not available |
| `lando-roots/root-owned-entries` | Non-root caller with scanned, repairable root-owned entries | Ask in terminal; approval runner executes ownership repair only for the approved targets; rescan | `fixOutcome: recovered`, passing ownership check | `skipped-manual` if it cannot ask; `failed` with redacted cause or entries still owned by root; unrepaired ownership failures exit 1 | Linux, same-filesystem owned files and directories; hard links, symlinks, and provider storage remain excluded |
| `lando-roots/database-admin-seed-root` | Seed storage privacy check refuses a covered default directory that can be tightened | Ask in terminal; remove group and other write bits on the verified directory descriptor; leave seed contents alone | `fixOutcome: recovered`, passing seed-root check | Warn with `skipped-manual` without terminal, or `failed` on unsuccessful apply or recheck | Linux, default location under private ancestry |
| `lando-roots/web-report-storage` | Report storage privacy check refuses a covered default directory that can be tightened | Ask in terminal; tighten the verified directory descriptor to `0700`, or remove group and other write bits on a refused default cache root; recheck | `fixOutcome: recovered`, passing storage check | Warn with `skipped-manual` without terminal, or `failed` on unsuccessful apply or recheck | Linux, default location under private ancestry |

From `native/`, run `bash acceptance/oracle/doctor-live.sh <idle-disposable-engine-home> <reference-lando> <native-lando>` to compare JSON checks and skips, text stdout/stderr, and exit status for all eleven scenarios; differences fail the run and raw captures stay in the supplied home.

Run `python3 -B acceptance/oracle/doctor-fix.py <reference-lando> <native-lando>`
to compare every directory and ownership repair: question, answer, warning,
result, files left behind, and a second run. The ownership cases use a
disposable user and mount namespace with a stand-in `sudo`; they need
subordinate UID and GID mappings.
