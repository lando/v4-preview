# Isolated native provider acceptance plan

This is a proposed gate for the next integration. It supplies no live engine evidence.

## Isolation and baseline

Run `./test.sh` from this directory using preinstalled Blood 0.0.26, Clang, libcurl development files, readelf and Python. Use a fresh private temporary directory for HOME, caches, runtime roots and peers. Pass only the build tools' PATH and synthetic settings. Disable network access and keep host engine sockets, contexts, credentials and real app roots outside the test environment. Allow only private Unix sockets for the GET probe. Exchange lifecycle messages through pipes with an in-memory peer. Never forward them to an engine. Reap children and discard the directory on every outcome.

For offline differential runs, stage unmodified TypeScript sources and already resolved, lock-matched dependencies in a disposable tree. Run `reference.ts` against the release probe and `lifecycle-reference.ts` against the release fixture and schedule driver with pinned Bun and `--no-install`. The current `reference.sh` installs dependencies and needs registry access. Mark comparisons missing if the offline tree is unavailable.

## Cases to prove

Reference paths below are relative to `container-runtime/src/`.

| Area | Expected evidence |
| --- | --- |
| Selection and HTTP | Compare method, encoded path, retry count and final result against `docker/api-prefix.ts`, `docker/api-version.ts` and `podman/api-client.ts`. Include incompatible ranges, unrelated errors, truncated bodies and cancellation before connection, during transfer and between attempts. Require zero partial JSON and prompt peer disconnect. |
| Ordinary list | Match `container-provider.ts` (`makeAppliedPlanServiceList`) and `podman/discover.ts`. Inspect planned services first. Test absent containers, app scoping, scratch inclusion, unplanned merging by ID, changed roots, replacement and missing inspections. Compare full rows before probe redaction. |
| Creation and reuse | Derive requests from `service-create-lowering.ts` and `service-create-request.ts`. Compare fingerprints, labels, feature floors and POST bodies. Exercise `podman/bring-up.ts` conflict handling with fresh matching, foreign and missing identities. Require no subsequent start after refusal. |
| Start and stop | Compare `service-lifecycle.ts`, `service-start-schedule.ts`, `service-stop-schedule.ts` and `stop-container.ts`. Test healthy and completed dependencies, identity changes during consumer creation, reverse stop order, repeated operations and failed stops with observed exit. TypeScript treats stop 404 as absent and 304 as already stopped. Record the fixture's extra absence check separately. |
| Failure and recovery | Inject cancellation, malformed replies and peer loss after each staged operation. Require unchanged fixture state unless the final decision and process exit both succeed. Separately model real apply failures with retained resources, diagnostics and a successful retry as in `podman/bring-up.ts`. Fixture rollback cannot establish real recovery behavior. |
| Future streaming | Compare `streams.ts` and `podman/logs.ts` with synthetic split frames, slow consumers, truncated EOF and cancellation. Assert channel order, bounded buffering, no output after cancellation and descriptor cleanup. |

Record the commit, toolchain, platform, case counts, skips, stderr, exit codes, request traces and exact projected output. Compare error tags and remediation separately. Report divergences and unimplemented cases explicitly. Keep fixture, differential and live matrix counts separate. This plan covers **0 of 12 live cells**.

## Future disposable engine run

This milestone does not grant access to an engine. Require separate review of the adapter, authority and test environment before attempting live acceptance.

1. Have a trusted runner allocate a fresh single-use VM for each backend. The VM must have a private unprivileged engine, empty store, no forwarded host sockets or directories, no credentials, no external network and a preloaded synthetic image pinned by digest. If a backend needs broader access, mark that cell unavailable. Never substitute a shared developer daemon.
2. Have the runner provide a single local endpoint and attest the engine incarnation, isolation, image inventory, workspace and empty resource inventory. Abort without touching any resources if the attestation is absent, stale or inconsistent. The process-local synthetic receipt cannot satisfy this requirement.
3. Allocate a fresh app root and instance in the VM. Authorize only that instance and the reviewed lifecycle actions. Record returned full resource IDs and run identities in a runner-controlled ledger. Require identity checks at the operation boundary. Exercise matching labels without a ledger entry, replacement, stale completion, canceled operations and provider restart using runner-created synthetic resources in separate VMs.
4. Compare isolated runs of the reference and native implementation from identical snapshots. Capture only redacted request metadata, service order, exit status, gates, retained synthetic IDs and recovery outcomes. Check for an untouched independent synthetic control resource. Any unknown target, leaked output, unbounded wait or unconfirmed settlement fails the case.
5. Destroy the entire VM through its supervising runner on success, timeout or failure and record teardown confirmation. Never attempt global engine cleanup. Count a live cell only with matching evidence, confirmed teardown and a reviewed explanation of differences.
