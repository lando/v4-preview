# Selected start fixture

This workspace member tests one in-memory activation of db and optionally web. It has no CLI input, endpoint, image lookup or production routing. The compiled trace writer emits fixed cases to stdout. The upstream TypeScript harness constructs plans and injects in-memory effects. It never executes the fixture command.

## Integration with the app trial

The future composition test should keep the original typed request evidence detached in apptrial. Verify provider docker, primary web, both busybox:1.37 references, exact container names lando-demo--db and lando-demo--web when selected, request identities and the required service_completed_successfully edge there. Project only id demo, root /synthetic and ordered service name, v5 fingerprint, gate and dependency names into disposable.App. Call handoff.admit(app) and require Some(plan).

| Request | Ordered projection | Expected checks |
|---|---|---|
| db | db Running with no dependencies | none |
| web | db Completed, then web Running depending on db | db exit |

The handoff checks the projection only. It cannot reconstruct omitted request evidence or authorize a write. Test both projections with pair.simulate(plan, 0, .None). A nonzero exit for web selection should confirm db's start and block web. Compare successful starts with disposable.open and disposable.execute as in handoff/contracts.blood. That transactional fake rolls back failed attempts. The trace model deliberately retains the confirmed prefix and never infers rollback. No dependency on the unpublished apptrial package.

## Semantics and evidence

pair.lower also accepts started, healthy and optional edges for scheduler comparisons outside the exact handoff. Each run owns a new synthetic realm and service run receipts. A start remains pending through identity confirmation. Interrupted means no pending write. Unconfirmed identifies the pending service. Neither grants permission to retry. Confirmed records accepted starts, not continued health. A valid negative observation may be waived on an optional edge. Lost or mismatched observations interrupt the fixture even on optional edges.

From native/provider run blood --frozen check, blood lint, blood test --release and bash graph/reference.sh. The comparison needs cached effect and semver versions from bun.lock, the pinned Bun and Blood versions and Linux readelf. It compares selected order, attempted services, checks, gate IDs and cancellation with selectRebuildPlan and runServiceStartSchedule. It checks upstream exit evidence and commonContainerLabels fingerprints separately. The 24 ordinary cases cover two selections, three conditions, two required flags and exits 0 and 7. Four more inject Effect interruption at health or completion gates. Ambiguous replies, identity replacement and pre-dispatch cancellation are synthetic contract tests only.

No live readiness, timers, retries, parallel graph, app integration, create/stop or transport coverage is claimed by this fixture. The existing single-service HTTP trial remains separate.
