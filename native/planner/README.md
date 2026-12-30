# Native planner

The planner turns a resolved Landofile document plus host facts, provider capabilities and config into an `AppPlan` from `@lando/plan`. Only the finalizer (`assemble_plan.blood`) constructs `plan.ServicePlan` and `plan.AppPlan`, and only the boundary (`main.blood`) calls `plan.encode`.

## What changed for family authors

- **Field accounting.** Broadcast a field only when the family implements it. Core-owned service fields live in `claims.blood`; a family adds its own keys in its `claims` function (`Family.claims`). Any raw document, service, route, build or mount key that is not claimed, or a claimed key with an unported shape, fails with tag `Unsupported` and the full path of the offending key before a plan is returned. Do not add a `ServiceConfig` field until the family claims and consumes it.
- **Base features.** Families no longer repeat the eleven lando feature lines. Core composes base features by priority from `draft.base` (`features.blood: base_features`); a family appends only its own features with priorities and core merges by priority. Base `lando` owns user-id 300, storage 500, env 700, app-mount 800, healthcheck 900, certs 1000, security 1100, ssh-agent 1200, host-proxy 1250, user 2000. A non-lando base such as `l337` gets only what its family declares.
- **App features.** `app_features.blood` defines the typed `AppFeature` hook. `declare_endpoints` runs after all service features and before route selection; `apply` runs after routes are computed and before service finalization. Both receive the full mutable draft list, so an app feature selects drafts by type or capability and mutates them (the LEMP PHP-FPM wire is the reference example). Register in `builtin_app_features`; do not edit the core.
- **TypeDef data.** `service_types.blood` holds plain owned `TypeDef`/`ImageIdentity`/`FileRequest` records: exact IDs, versions/artifacts, extends, planned port and image identity. `lookup_type` tries the exact ID first, then the version fallback, so `node:99` reaches the node family and is refused by the family rather than by prefix matching. Families export their `types` table through `Family.types`; SDK plugin contributions should construct the same plain records without importing planner state.
- **Admission.** `resolve_plan` admits its `AppPlan` through `plan.admit` before returning; callers encode `ExecutablePlan.desired`.
- **Ops entry point.** `start`, `info`, `config` and `--dry-run` call `planner.plan_app`. It does not read the environment.

```blood
pub fn plan_app(loaded: LoadScoped, facts: HostFacts, config: PlanConfig) -> plan.AppPlanBase fails { Issue }
```

`LoadScoped` is the load-scoped Landofile (`document`, `source`, `raw_document` for claims). `HostFacts` is the invoking host. `PlanConfig` names every other observation: `app_root`, `data_root`, `data_name`, `repo_group_key`, `resolved_at`, `files`, `capabilities`. `resolve_plan(PlanRequest)` remains the JSON-oracle wrapper around the same path.

## Service family author guide

Settled core shape (php/data CORE is in the trunk): `ServiceDraft` carries `planned_port: Option<plan.Port>`, `readiness`/`readiness_source`, `log_sources: Vec<LogSource>`, `certs`, build-step `user`/`acquisitions`/`depends_on`/`build_key_inputs`, tooling `user`/`dir`/`env`, `normalized_environment`, and `generated_certificate_port`. `assemble_plan` evaluates `{{ services.* }}` env facts, then `declare_app_endpoints`, then routes (HTTPS backends get mkcert TLS + internal alias), then app features, then `finalize_service`. Families register in `builtin_families` only and must not edit `assemble_plan`, `draft`, `finalize`, `finalize_helpers`, or `plan_input`.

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

## Waiting on Landofile source mapping

Recipe tooling provenance (lamp, backdrop, joomla, laravel `mariadb`, craft) compares as `variants/N/config/...` in the TypeScript plan and `tooling/<task>` or `services/<name>/type` in this planner. That is not a native path-construction bug: `engine/src/planner/tooling-provenance.ts` calls `getLandofileValueSource(input.provenance, ["tooling", name])`, which rewrites the flattened path through the load-time site map to the recipe source (`variants/N/config/tooling/create-project`, `variants/N/config/services/database/type`, and nested override paths). The oracle `compare.py` input has no that map, so this planner must not invent it. `landofile.LoadScoped` is the owner; when it records file, line and path per node, pass that map into `PlanRequest` / `plan_app` and resolve origins the same way `getLandofileValueSource` does. Until then those five recipes stay waiting.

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
