# Native planner

The planner turns a resolved Landofile document plus host facts, provider capabilities and config into an `AppPlan` from `@lando/plan`. Only the finalizer (`assemble_plan.blood`) constructs `plan.ServicePlan` and `plan.AppPlan`, and only the boundary (`main.blood`) calls `plan.encode`.

## Service family author guide

A service family is one file plus one registration entry. Do not edit the draft, shared features or app assembly to add a family.

1. Create `family_<name>.blood`.
2. Export a `Family`:
   ```blood
   pub fn <name>_family() -> Family {
       Family { id: "<name>".clone(), resolve: resolve_<name> }
   }
   ```
3. Implement `fn resolve_<name>(ctx: PlannerContext, config: ServiceConfig, mut draft: ServiceDraft) -> std.Result<(), Issue>`:
   - validate supported references/versions and return a typed `Issue` on failure (never fall back to `lando`);
   - set `draft.plan_type`, `draft.service_type_id`, `draft.base`, `draft.planned_port`, `draft.app_mount_target`, `draft.image_identity`, and any normalized family state;
   - append `FeatureSpec` values in reference order, e.g. `draft.features.push(feature_spec("service-lando.<name>", apply_<name>_feature))`;
   - contribute tooling tasks with `add_tooling_task`, launchers with `add_launcher`, and provenance into `draft.provenance`.
4. Family features are pure `fn(PlannerContext, mut ServiceDraft)` functions that use the draft operations: `env_text`, `add_mount`, `add_store`, `add_data_tree`, `add_build_step`, `add_endpoint`, `add_host_alias`, `add_tooling_task`, `add_launcher`, `extension_set`, plus `ref_artifact` and command helpers.
5. Register the family in `builtin_families()` in `families.blood`. That registry is the only shared file a family author adds a line to. Feature ids are stable strings; order in `draft.features` is recorded in `extensions["@lando/core/service-features"].featureIds`.

Shared behavior is implemented once in `features.blood` (`lando.env`, `lando.app-mount`, `lando.certs`, `lando.security`, `lando.ssh-agent`, `lando.host-proxy`, `lando.user`, `lando.storage`, `lando.user-id`). Family features cover only their own family behavior.

Installed plugins use the same `Family`/`FeatureSpec`/`ServiceDraft` contract. Keep `TypeDef`/`TypeResolution` data plain and owned so the SDK can construct plugin contributions without importing the planner core; the planner core only consumes the resolved seed and draft.

## App-level facts

After family resolution and feature application, `assemble_plan.blood` derives routes, networking, stores, file-sync policy, effective tooling, provenance, launchers and invocation sites from the finished drafts in one pass each. Families never write a `ServicePlan` and never teach the app assembler about their type.

## Checks

```sh
# Build the standalone planner oracle binary (typed plan package included)
../planner/build-tool.sh /tmp/plan-tool

# Compare all 28 bundled recipes and check that the local fixtures are captured from the oracle
python3 oracle/compare.py /tmp/plan-tool

# Regenerate checked-in facts; without --write this is a real drift check
bun native/planner/generate_plan_data.mjs
bun native/planner/generate_plan_data.mjs --write

# Add a new oracle input fixture (app directory under oracle/fixtures/apps/<name>)
python3 native/planner/oracle/capture_fixture.py <name>
```

The comparator feeds captured input facts (identity, host, roots, project-file observations), never values read back from the expected plan. It compares structured failures as well as successes, masks only `resolvedAt` and certificate CA owner digests, and prints the number of differing paths plus the first few for every case. `hugo`, `eleventy`, `two-node` and `compose-l337` are the interface fixtures.

## LEMP seam sketch

The nginx/PHP-FPM edge is an app feature, not a service-family loop. `nginx` resolves as a normal web family that declares its HTTP endpoint and records `backend`. After all service seeds resolve, an app feature inspects finished drafts: for each selected `nginx` draft with a `backend`, it looks up the target `php:*` draft with `via == "fpm"`, computes the PHP listen port, and mutates the nginx draft's command (generated FastCGI launcher) and working root through a draft mutation. The PHP draft itself is untouched; nginx contributes the healthy dependency and generated TLS when its routes bind. This keeps worker registration, endpoint selection, route binding and mount finalization in the core while the feature mutates only drafts by capability (`selected` views plus `forEachMutable` semantics).

## Legacy catalog

The older static-preflight helpers moved from `native/app` still live in this package until their CLI callers move to this planner. New planning code must use the draft/family path above and must not extend `plan.blood`, `registry.blood`, `strict.blood` or the old catalog projections.
