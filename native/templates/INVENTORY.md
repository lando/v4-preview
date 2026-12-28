# Native template acceptance inventory

Reference revision `75f8ba63a59282e02388ad3465c62710cfe76392`. Counts describe
the checked-in sources. File counts below exclude manifests and documentation.
Run `python3 -B test_catalog.py` here with Python 3 and PyYAML. This checks
catalog inputs independently of the Blood executable. `python3 -B catalog.py`
prints the build-time JSON, which contains more than the binary includes.

| Source | Entries | Source files | Native coverage |
| --- | ---: | ---: | --- |
| `templates/hugo` | 1 | 7 | New project. Preserve Hugo syntax in archetypes and layouts. Render the TOML title from the destination. |
| `templates/drupal-module` | 1 | 1 | New project. Validate the machine name before using it in both path and content. Existing-project webroot selection is excluded. |
| `templates/{mean,node-postgres,rails}` | 3 | 4 | New projects only. One Node + Postgres plan, two Rails database choices, eight MEAN Node/Redis combinations. Render inert pinned Landofiles. |
| `templates/{mailpit,redis}` | 2 | 0 | Describe and [preview](PREVIEW.md) canonical synthetic inputs. No project reads or writes. |
| `templates/plugin` | 1 | 1 | Describe only. See [payload measurements](PLUGIN.md). All eight variants require the scaffold planner, pinned SDK and measured authoring kit from `core/src/cli/templates/plugin.ts`. |
| `starters/static-site` | 1 | 3 | Index data only. Never resolve this as a bundled ID or treat the working tree as the pinned Git revision. |
| `core/src/recipes/builtin` | 28 | 13 | List all recipe summaries in build order. Only Node + Postgres uses two captured recipe assets directly. No general init, expression evaluation or migration apply. |

The eight bundled templates carry 8,406 bytes in 13 assets. Twelve of these
assets feed the five runnable templates. The starter contributes a separate
1,213 bytes. The generator reads ordinary UTF-8 files, including dotfiles,
and specializes five new-project declarations and two preview declarations. Its SHA-256 checks detect
changes to the normalized manifests, paths and content at build time. They
cannot authorize external input. Source order and projections come from
`core/build.config.ts`, `scripts/build-bundled-{recipes,templates}.ts` and
`scaffold/src/{bundled-templates,file-message-declarations}.ts`.

The three recipe templates generate nine files in total, including three
Landofiles. They use no confidential inputs. Rails build commands, service
expressions, credential references and generated JavaScript remain inert
file content. No template execution, start or plugin installation is part
of creation. Only bundled templates qualify for this consent exemption.
The TypeScript comparison covers supported successful cases, excluding
interactive sessions, unknown flags and exact failure wording.

## Remaining acceptance work

- **Recipes.** The generator imports six literal metadata fields per recipe.
  The list command projects id, title and description. Compiling the other
  declarations requires inheritance, computed defaults, option constraints,
  variants and expression handling. In `core/src/recipes/builtin/scaffold-assets.ts`
  five recipes own auxiliary bytes by destination. Eleventy has one file,
  Hugo seven, MEAN two, Node + Postgres two and Rails one. The other 23
  recipes have none. The Hugo recipe and template share four
  files (three layouts and one archetype) but differ elsewhere. Reuse requires byte comparison
  against `core/test/recipes/bundled-scaffold-assets.test.ts`.
- **Migrations.** No write or conversion of an old project is supported.
  `app/migration.blood` derives IDs for already validated bundled recipe
  coordinates. Its test checks the six canonical hunks and one local override
  in `core/test/cli/fixtures/recipe-migrations.ts` across two edges and all
  five hunk kinds (option-default, add, remove, rename, replace). An eighth
  vector checks UTF-8 and JSON escaping. The caller must validate the chain.
  `sdk/src/recipes/migration-chain.ts` orders twelve failure reasons from
  callable apply through hunk ID collision. Before applying anything, require
  matching producer, version, digest, snapshots, derived hunk IDs and a
  contiguous chain. Preserve custom options, renamed services and takeover
  state. Check coupled writes through managed-file recovery.
- **Source and consent.** Local, Git, index and plugin acquisition and
  composition remain excluded. Reviewed sources still require acquisition,
  commit identity, runnable digest and scope-bound consent. The reference
  `engine/src/templates/consent-policy.ts` binds provenance and revision,
  destination and occupancy, effective action fingerprint and host exposures.
  A files-only receipt excludes environments, host exposure, trust reasons
  and non-file steps. Recheck evidence after review. Never use a plan hash
  as permission to run arbitrary code.
- **Execution.** No gitInit, run, exec, task, uses, nested template or command
  steps. Implement authority for app steps, existing projects, agent forwarding,
  plugin code, privileged commands and host exposure before enabling execution.
  Downstream project and command authorization remain distinct. Local
  `recipe.ts` also requires host authority per `core/src/recipes/ts-consent.ts`.
  Prompt suppression or `--yes` cannot grant it.
- **Reference tests outside the native suite.** Counted by tracked
  `*.test.ts` files at the reference revision, there are 16 under
  `core/test/templates`, 3 under `engine/test/templates`, 4 under
  `scaffold/test`, 128 under `core/test/recipes` and 18 under
  `sdk/test/recipes`. This is a targeted inventory, excluding separate CLI
  and guide cases. The three matching compiled integration suites under
  `core/test/build` are `template-create`, `template-rendering` and
  `recipe-support-files`. None of these counts represent native test passes.
