# Native planner

The planner turns a resolved Landofile document plus host facts, provider capabilities and config into an `AppPlan` from `@lando/plan`. Only the finalizer (`assemble_plan.blood`) constructs `plan.ServicePlan` and `plan.AppPlan`, and only the oracle CLI in `cli/` (package `planner_cli`) calls `plan.encode`.

## What changed for family authors

- **Service settings.** `claims.blood` lists every setting a service can have. A type that reads one of `READ_OR_REFUSED` (`webroot`, `creds`, `ini` and others) names it in `Family.reads`; on any other type it is an error. A type leaves a setting from `TYPE_FIELDS` alone when it does not read it. Any other key, or a value a rule does not cover, fails with tag `Unsupported` and the full path of the key before a plan is returned.
- **Base features.** Families no longer repeat the eleven lando feature lines. Core composes base features by priority from `draft.base` (`features.blood: base_features`); a family appends only its own features with priorities and core merges by priority. Base `lando` owns user-id 300, storage 500, env 700, app-mount 800, healthcheck 900, certs 1000, security 1100, ssh-agent 1200, host-proxy 1250, user 2000. A non-lando base such as `l337` gets only what its family declares.
- **App features.** `app_features.blood` defines the typed `AppFeature` hook. `declare_endpoints` runs after all service features and before route selection; `apply` runs after routes are computed and before service finalization. Both receive the full mutable draft list, so an app feature selects drafts by type or capability and mutates them (the LEMP PHP-FPM wire is the reference example). Register in `builtin_app_features`; do not edit the core. Clones are added after `apply`: `cloned_services.blood` copies a finished parent draft for each `from:` worker and each schedule companion.
- **Admission.** `resolve_plan` admits its `AppPlan` through `plan.admit` before returning; callers encode `ExecutablePlan.desired`.
- **Ops entry point.** `start`, `info`, `config` and `--dry-run` call `planner.plan_app`. It does not read the environment.

```blood
pub fn plan_app(loaded: landofile.LoadScoped, move facts: HostFacts, move config: PlanConfig) -> plan.AppPlanBase fails { Issue }
```

`landofile.LoadScoped` is what the loader returns: the merged document, the sites it left for planning, and the origin of every value. `HostFacts` is the invoking host. `PlanConfig` names every other observation: data root, data name, repository group, resolve time, file facts and provider capabilities. `resolve_plan` returns the admitted `ExecutablePlan` or a typed `Issue`.

## Service family author guide

Settled core shape (php/data CORE is in the trunk): `ServiceDraft` carries `planned_port: Option<plan.Port>`, `readiness`/`readiness_source`, `log_sources: Vec<LogSource>`, `certs`, build-step `user`/`acquisitions`/`depends_on`/`build_key_inputs`, tooling `user`/`dir`/`env`, `normalized_environment`, and `generated_certificate_port`. `assemble_plan` first fills in the settings that read another service, in the order services read each other: it resolves the services without the settings still open, takes the ports, credentials and URLs from that, and writes the next group of settings into the document. Then it resolves every service. Then come `declare_app_endpoints`, then routes (HTTPS backends get mkcert TLS + internal alias), then app features, then `finalize_service`. Families register in `builtin_families` only and must not edit `assemble_plan`, `draft`, `finalize`, `finalize_helpers`, or `plan_input`.

A service family is one file plus one registration entry. Do not edit the draft, shared features or app assembly to add a family.

1. Create `family_<name>.blood`.
2. Export a `Family`:
   ```blood
   pub fn <name>_family() -> Family {
       Family { id: "<name>", base: "lando", reads: ["creds"], resolve: resolve_<name> }
   }
   ```
3. Implement `fn resolve_<name>(ctx: PlannerContext, config: ServiceConfig, mut draft: ServiceDraft) -> std.Result<(), Issue>`:
   - validate supported references/versions and return a typed `Issue` on failure (never fall back to `lando`);
   - set `draft.plan_type`, `draft.service_type_id`, `draft.base`, `draft.planned_port`, `draft.app_mount_target`, `draft.image_identity`, and any normalized family state;
   - append `FeatureSpec` values in reference order, e.g. `draft.features.push(feature_spec("service-lando.<name>", 600, apply_<name>_feature))`;
   - contribute tooling tasks with `add_tooling_task`, launchers with `add_launcher`, and provenance into `draft.provenance`.
4. Family features are pure `fn(PlannerContext, mut ServiceDraft)` functions that use the draft operations: `env_text`, `add_mount`, `add_store`, `add_data_tree`, `add_build_step`, `add_endpoint`, `add_host_alias`, `add_tooling_task`, `add_launcher`, `extension_set`, plus `ref_artifact` and command helpers.
5. Register the family in `builtin_families()` in `families.blood`. That registry is the only shared file a family author adds a line to. Feature ids are stable strings; order in `draft.features` is recorded in `extensions["@lando/core/service-features"].featureIds`.

Shared behavior is implemented once in `features.blood` (`lando.env`, `lando.app-mount`, `lando.certs`, `lando.security`, `lando.ssh-agent`, `lando.host-proxy`, `lando.user`, `lando.storage`, `lando.user-id`). Family features cover only their own family behavior.

Installed plugins use the same `Family`/`FeatureSpec`/`ServiceDraft` contract. Keep family records plain and owned, so the SDK can construct plugin contributions without importing the planner core.

## App-level facts

After family resolution and feature application, `assemble_plan.blood` derives routes, networking, stores, file-sync policy, effective tooling, provenance, launchers and invocation sites from the finished drafts in one pass each. Families never write a `ServicePlan` and never teach the app assembler about their type.

## Where each rule lives

| Rule | File |
| --- | --- |
| Route shorthand, objects, filters and their validation | `route_input.blood` |
| Endpoints, published and exposed ports, listeners a route implies | `endpoint_plans.blood` |
| Compose runtime settings, labels and `x-` fields | `compose_knobs.blood` |
| Mounts, volumes, tmpfs, excludes and includes | `service_mounts.blood` |
| Mount targets Lando or the kernel owns | `reserved_paths.blood` |
| Top-level `configs` and the files services mount from them | `config_grants.blood` |
| Top-level `secrets`, secret grants, build secrets and `*_FILE` variables | `secret_files.blood` |
| App networks, aliases and the DNS and container names they claim | `service_networks.blood`, `networks.blood` |
| Files and directories `configFiles` puts at a daemon's config path | `config_files.blood` |
| Inherited proxy and CA certificates, and `NO_PROXY` | `network_trust.blood` |
| Compose builds, `build` scripts, `pull_policy`, prepare jobs | `image_builds.blood` |
| Which services and own facts an expression may read | `service_references.blood` |
| The value of an expression planning can settle | `service_expressions.blood` |
| Expressions a run reads, the values they keep from planning, and what an approval shows | `invocation_sites.blood` |
| Tasks from the Landofile and from services, `toolingDefaults`, and where each part was written | `app_tooling.blood` |
| Env files, for one service and for all | `env_files.blood`, `../landofile/env_file.blood` |
| The host files planning reads | `observed_files.blood` |
| What a provider can do, and the refusals that follow | `capabilities.blood` |
| Who a service runs as, and whether an image renumbers its user | `service_identity.blood` |
| Log files a service declares | `service_logs.blood` |
| Expression helpers, and how JavaScript compares and prints values | `../landofile/helpers.blood`, `../landofile/js_values.blood` |
| Event data in host commands | `event_host_data.blood`, `../landofile/host_code.blood` |
| Shell syntax a host command can't use | `host_shell.blood` |
| Where a command may hold a secret | `../landofile/shell_context.blood` |
| Values that bind a secret at load; planning binds those that also read the app or a service | `../landofile/eval.blood` (`eval_binding`), `service_expressions.blood` |
| Event steps | `app_events.blood` |

A setting or value no rule covers is refused by name. Nothing is skipped.

Planning itself reads no files. The caller passes `PlanConfig.files`, which `observe_files` fills from the document: env files, `configFiles` files and directories, the files top-level configs name, and paths a mount excludes. A path without an entry is refused. The caller also asks for host approval: a bind mount outside the app plans like any other.

A proxy or CA certificate from Lando's own config or environment is not an input yet. Until it is, a caller that has one must not use this plan for a service that inherits it.

## Checks

```sh
# Build the standalone planner oracle binary (typed plan package included)
../planner/build-tool.sh /tmp/plan-tool

# Load and plan every documented Landofile and compare the stored reference plans (test.sh runs this)
python3 acceptance/oracle/plans.py check /tmp/plan-tool

# Compare the bundled recipes and the local fixtures with their reference plans
python3 oracle/compare.py /tmp/plan-tool

# Regenerate checked-in facts; without --write this is a real drift check
bun native/planner/generate_plan_data.mjs
bun native/planner/generate_plan_data.mjs --write

# Add a new oracle input fixture (app directory under oracle/fixtures/apps/<name>)
python3 native/planner/oracle/capture_fixture.py <name>
```

The comparator feeds captured input facts (identity, host, roots, project-file observations), never values read back from the expected plan. It compares structured failures as well as successes, masks only `resolvedAt` and certificate CA owner digests, and prints the number of differing paths plus the first few for every case. `hugo`, `eleventy`, `two-node` and `compose-l337` are the interface fixtures.

## Legacy catalog

The older static-preflight helpers moved from `native/app` still live in this package until their CLI callers move to this planner. New planning code must use the draft/family path above and must not extend `plan.blood`, `registry.blood`, `strict.blood` or the old catalog projections.
