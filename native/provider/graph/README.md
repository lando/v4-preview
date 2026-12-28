# Selected start fixture

This workspace member tests one in-memory activation of db and optionally web. There is no endpoint, image lookup or production routing. The compiled trace writer emits fixed cases to stdout. The upstream TypeScript harness constructs plans and injects in-memory effects. It never executes the fixture command.

## Integration with the app trial

The separate stdio caller accepts an SDK fixture and selection. It passes the opaque result of apptrial.lowerSynthetic to a capability-free check. Only id, root, service names, fingerprints, gates and dependency names enter disposable.App. The compiled app reference compares detached request evidence for both service declaration orders. The compiled scheduler reference compares selected order, attempts, checks, blocked gate and interruption for four cases.

| Request | Ordered projection | Expected checks |
|---|---|---|
| db | db Running with no dependencies | none |
| web | db Completed, then web Running depending on db | db exit |

The six cases cover both successful selections, db exit 7 blocking web, cancellation during the completion wait, a lost web confirmation, and rejection of either a substituted db fingerprint or a removed dependency. The last two are native-only checks. A lost confirmation preserves the confirmed db start and leaves web unconfirmed. The handoff checks only the projection. It cannot authorize a write. The separate disposable.execute tests model transactional rollback.

The harness stages the app library without its CLI, as in app/trial/test.sh. It uses only the pure lifecycle planner from provider/lib. No transport source or FFI enters the staged workspace. The compiled Bun oracles leave the SDK test barrel’s unused TypeScript import-boundary helper external.

## Semantics and evidence

pair.lower also accepts started, healthy and optional edges for scheduler comparisons outside the exact handoff. Each run owns a new synthetic realm and service run receipts. A start remains pending through identity confirmation. Interrupted means no pending write. Unconfirmed identifies the pending service. Neither grants permission to retry. Confirmed records accepted starts, not continued health. A valid negative observation may be waived on an optional edge. Lost or mismatched observations interrupt the fixture even on optional edges.

From native/provider run blood --frozen check, blood lint, blood test --release and bash graph/reference.sh. The comparison needs cached effect and semver versions from bun.lock, the pinned Bun and Blood versions and Linux readelf. It compares selected order, attempted services, checks, gate IDs and cancellation with selectRebuildPlan and runServiceStartSchedule. It checks upstream exit evidence and commonContainerLabels fingerprints separately. The 24 ordinary cases cover two selections, three conditions, two required flags and exits 0 and 7. Four more inject Effect interruption at health or completion gates. Ambiguous replies, identity replacement and pre-dispatch cancellation are synthetic contract tests only.

No live readiness, timers, retries, parallel graph, production app integration, create/stop or transport coverage is claimed by this fixture. The existing single-service HTTP trial remains separate.
