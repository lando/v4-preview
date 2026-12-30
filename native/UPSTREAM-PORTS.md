# TypeScript upstream ports

The merge brings TypeScript main at `60e23e3d291560c759132309bcd944f490513622`
into Blood at `5503958d84a4dd0e51918c5b352dfe505235ff39`. The fork is
`c16b33879e8ca98fe96f3db559b0d62e00a046ca`. These 26 upstream changes are
reference behavior. The TypeScript merge gives them no native parity credit.

| Upstream | Behavior or maintenance | Native owner and acceptance |
|---|---|---|
| #4390 | Nightly install coverage and failure reporting | Platform and acceptance. Port coverage/reporting when native distribution qualifies. |
| #4415 | Report all missing build secrets | Config and App. Aggregate names safely before activation and test that values stay out of errors. |
| #4393 | Shared install, update and rollback path | Platform. Verify convergence, interrupted writes and rollback with synthetic installs. |
| #4395 | Separate uninstall plan from execution | Platform. Test read-only planning and execution against a disposable install. |
| #4398 | Refuse uninstall while in use | Platform and SDK. Check live lease and stale lease behavior before removal. |
| #4399 | Typed uninstall errors | SDK. Map stable errors to CLI diagnostics and test both. |
| #4447 | Retry Windows replacement/removal during antivirus holds | Platform. Verify bounded retries on a Windows runner. |
| #4444 | Keep Mutagen test daemon alive on Ubuntu 26.04 | Platform and acceptance. Reuse the runner controls for native sync qualification. |
| #4430 | Prevent project Git config from launching host programs | Platform and App. Prove safe Git invocation with inert hostile-config fixtures. |
| #4418 | Accept post-command trust flag and scope saved consent | CLI and SDK. Cover placement, durable scope and refusal before execution. |
| #4419 | Prompt for increased host access and support Podman seccomp profiles | Provider, CLI and UI. Verify consent transitions and provider-specific profile mapping. |
| #4421 | Read a named-pipe env file once with a one-minute bound | Platform and Config. Test timeouts, single read, and bounded input consumption. |
| #4422 | Skip consent on access reduction and report changes since approval | SDK and UI. Test reductions, increases and typed diffs of approvals. |
| #4423 | Report invalid build folders before activation | App and Config. Check ordering and refusal before provider effects. |
| #4424 | Resolve full-fork external inputs from the app's read locations | App and Platform. Cover relative inputs and containment with synthetic forks. |
| #4427 | Consent scoped to named environment inputs | Config, SDK and UI. Check per-name approval, scope growth and redacted diagnostics. |
| #4428 | Consent scoped to named secrets | Config, SDK and UI. Check independent secret approval and denied reads using canaries. |
| #4409 | Track live Workspace use and recover abandoned staging | Platform and App. Verify locks and journal replay with interruption fixtures. |
| #4456 | Engine-bound image identity, publication and volume removal guards | Provider. Test identity changes, cross-engine refusals and guarded volume deletion. |
| #4457 | Coordinated multi-store checkpoints | App and Provider. Verify consistent capture, restore and partial failure recovery. |
| #4459 | Isolated seeded Git worktree apps | App and Platform. Wired app:worktree:* is separate from internal Workspace APIs. Verify provider-free create without start, list the uninitialized app, and preserve the source. |
| #4460 | Read-only previews for app and worktree destruction | App, CLI and UI. Wired --dry-run. Compare plan and refusal outputs with filesystem snapshots. |
| #4461 | Journaled missing-root cleanup with backup holds | App, Provider and Platform. Test crash recovery and hold enforcement before cleanup. |
| #4435 | Create standalone Workspace repositories | Platform and App. Internal Git library operation. Test independent history and safe initialization at the library boundary. |
| #4436 | Move Workspace commits between repositories | Platform and App. Internal Git library operation. Verify bounded transfer and refusal with synthetic repositories. |
| #4469 | Inspect a Workspace and export a patch | Platform and App. Internal Git library operations. Test status and patch output at the library boundary. Planned workspace:status/export commands are unwired and have no CLI parity case. |

## Reference qualification

Keep `48d4e918701ed311fcef13826167c09619fdc4f2` and its existing native
acceptance inputs immutable as the historical lane. Stage the exact new main
commit in a separate checkout using the committed Bun version and frozen
`bun.lock`. Build and qualify the actual TypeScript CLI with fresh synthetic
roots. Record source, lockfile, toolchain and binary identities. Compare
upstream's own affected tests and safe entry-point probes before treating new
captures as expectations. Keep a separate denominator for new behavior and
record expected historical differences, unavailable runners and refusals.

Port shared invocation consent and safe host Git observation before dependent
Workspace reads and lifecycle mutations. Qualify read-only inspection and
destroy previews before wiring any state change. Gate checkpoint, recovery and
cleanup changes on engine identity, live-use tracking and journal failure tests.
