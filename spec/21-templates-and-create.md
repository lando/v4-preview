# Lando v4: Templates and `lando create`

> **Part 21 of 22** · [Index](./README.md)
> **Read next:** [22 Agent-Based Development](./22-agent-development.md)

**Templates** generate projects and add to existing ones. A template asks questions, writes files, runs steps in containers, and writes Lando configuration. `lando create` applies one. It composes recipes (§8.8), the `lando` template engine (§7.3), source acquisition (§12.8), scratch apps (§21), and execution sessions (§22). This part defines the full design; [the roadmap](./ROADMAP.md) records implementation status.

---

## 23. Templates and `lando create`

### 23.1 What templates are

A template is a directory with a `template.yml` manifest, a file tree, and optional scripts. It is a different artifact from a recipe:

| | Recipe (§8.8) | Template |
|---|---|---|
| Produces | A Landofile and the support files it mounts | Project files, Lando configuration, and the effects of its steps |
| Answers | Persisted in `recipe.options` and read on every load | Used once; nothing about the template is stored in the project |
| Runs code | Never | Steps, in containers only |
| Applied by | `apps:init`, provider-free | `apps:create`, which needs a runtime only when a step does |

A template MAY wrap a recipe for its Lando part (§23.9), and MAY have no Lando part at all. `apps:init` remains the way to add Lando to code that already exists without running anything.

Rules that hold for every template, whatever its source:

- Nothing a template ships executes on the host. Scripts and commands run in containers (§23.8). Host effects happen only through Lando's own commands (§23.7) and through plugin code the user has trusted (§23.14).
- Lando never overwrites a file that existed before the run (§23.6).
- Every question is answerable without a terminal (§23.5), and the plan is computable without running anything (§23.12).
- A failed step is undone, and the run can be resumed or rolled back whole (§23.12).

The private `@lando/scaffold` package owns the pure parts shared by recipes and templates: manifest compilation, question resolution, file planning, and rendering plans. `@lando/sdk` owns the published schemas, errors, and events. The engine owns the operation that runs a plan. Core owns the CLI. Recipe code moves out of core into that package; core keeps no second copy.

### 23.2 Commands

**Initial Git scope.** `lando create` takes an explicit Git locator, resolves it to a commit, and applies a files-only template from the selected directory (§23.3–§23.6). It uses the template's `template.yml` and `files/`, not a copy of the repository or its Git metadata. It MUST NOT run source code, start an app, or require a provider. A request outside this scope MUST fail before writing the destination, never silently omit requested work. The full command family and run lifecycle below extend this scope.

| Canonical id | Alias | Contract |
|---|---|---|
| `apps:create` | `create` | Apply a template: `[<template>] [<destination>]` |
| `meta:templates:list` | `templates`, `templates:list` | List bundled, plugin, and reviewed-index templates; JSON is the canonical machine form |
| `meta:templates:describe` | `templates:describe` | Print a template's questions, values, steps, environments, requirements, and consent items without running anything |
| `meta:templates:validate` | `templates:validate` | Resolve, compile, and plan a template read-only and report issues |
| `meta:templates:trust` | `templates:trust` | List and revoke (`--revoke <id-or-prefix>`, `--revoke-all`) saved files-only source-trust receipts; native CLI only (§23.11) |

`apps:create` creates a new project by default. With a `<template>` and no `<destination>`, the destination is `./<id>`, named by the template id, for every source; with `--name <name>` it is `./<name>`; `.` names the current directory. With no `<template>`, an interactive invocation picks the template and then asks for the destination. `--checkpoint-for-export` requires an explicit `<destination>`. `--add` applies the template to the project that contains the current directory: the nearest ancestor holding a Landofile, else the current directory. In `--add` mode `<destination>` is a path inside that project, resolved against the current directory; omitted, it is the project root, or the folder the template's `addTo` names (§23.4), and it MAY be missing, empty, or occupied. `--name` then names the instance (§23.10); it selects a folder only as the last segment of an `addTo` folder. A destination outside the project, inside a different app nested in it, or past a `.lando.stop` boundary fails with `TemplateTargetError`.

`apps:create` flags: `--add`, `--name`, repeated `--answer key=value`, `--answers <file>`, one flag per question (§23.5), `--yes`/`-y`, `--approve <plan-digest>`, `--trust`, `--no-interactive`, `--interactive`, `--describe`, `--dry-run`, `--no-start`, `--abort`, `--keep-failed`, `--checksum`, and `--index-url`.

- With no `<template>`, an interactive invocation presents a picker over `meta:templates:list`. Each row shows the title and the `id` that selects the same template on the command line. A non-interactive invocation fails with `InteractionRequiredError` naming `lando templates`. Without `--add`, the picker leaves out the bundled templates whose `target` is `existing`. With `--add`, it lists the bundled templates whose `target` allows an existing project, plus the reviewed-index entries, then asks for the folder with the project root, or the template's `addTo` folder, as the default. An answer that a named `--add` destination would fail on is explained and asked again.
- `--describe` prints the `meta:templates:describe` result for the resolved template and exits. `--dry-run` resolves answers and prints the plan (§23.12) and writes nothing.
- `--approve <plan-digest>` applies the exact plan a prior `--dry-run` or `meta:templates:validate` reported under `approval.planDigest` (§23.11, §23.13). It recomputes the plan and compares the digest before reading receipts, prompting, or publishing. An exact match reports `consent: "approved"` without reading or writing the receipt store. A well-formed mismatch fails `TemplateConsentRequiredError` with `reason: "plan-changed"` without echoing either digest and without falling through to saved approvals, `--yes`, or a prompt; when the recomputed plan issues no digest, `--approve` fails with `approve-not-needed` for an exempt plan or `trust-required` with its trust reasons. A plan with nothing left to write ignores `--approve` (§23.11). `--yes` MAY accompany `--approve` to select default answers; it never overrides a mismatch. A malformed digest fails `CommandInputValidationError` (`field: "approve"`, `reason: "invalid"`); `--approve` combined with `--trust`, `--describe`, `--dry-run`, or any checkpoint flag fails the same error with `reason: "conflict"`. Both are checked before acquisition. An `--add` plan for a Git or reviewed-index source issues no digest (§23.11), so `--approve` fails `trust-required` there.
- A template question named `approve`, or one whose declared flag is `approve`, receives no per-question flag and is answered through `--answer approve=…` (§23.5).
- `--no-start` skips every step from the first `app:start` command step onward and reports them as skipped.
- `init` and `create` are reserved tooling names (§8.1.2). There is no `add` command.
- `apps:create` declares bootstrap `plugins`. Resolution, questions, planning, and consent MUST NOT contact a provider. Execution builds the scratch or app tier only when the plan contains a step that needs one, so a files-only template works before `lando setup`. A plan that needs a runtime MUST verify one is available before anything is written.

### 23.3 Sources and locators

One locator grammar, `SourceLocator`, names every remote or local source: `apps:create <template>`, `apps:init --recipe`, `apps:scratch:start --from`, `extends:` in recipes and templates, and template references inside a manifest. There are no per-scheme flags. `@lando/source-acquisition` owns the Git forms below. Includes (§7.7.1) and plugin installs and updates (§9.6) MUST use the same Git parser while retaining their own rules for non-Git sources.

| Form | Resolution |
|---|---|
| bare id (`[a-z0-9][a-z0-9-]*`) | Bundled only |
| `./`, `../`, `/`, `~/`, an absolute path, or a Windows relative path with backslashes on Windows (e.g. `.\starter`, `templates\foo`) | Local directory |
| `owner/repo[/subdir][@ref]` | Shorthand for the `github:` form |
| `github:owner/repo[/subdir][@ref]` | Git source on GitHub |
| `URL[@ref][#subdir]` | HTTP(S) or SSH Git URL (including `git+` forms), scp-style `git@host:path`, or a `file:` URL naming a Git repository |
| `npm:name[@version][#subdir]` | npm package |
| `archive:<https-url>[#subdir]` | Archive; `--checksum` is the expected SHA-256 |
| `plugin:<plugin>/<id>` | Template or recipe contributed by that plugin (§23.14) |
| `index:<name>` | Reviewed-index entry |

Acquisition goes through the source store (§12.8) with its integrity rules. A Git `@ref` is a literal tag, branch, or full commit; the `@` in a transport identity is not a ref separator. A subpath selects content inside the resolved tree, never a different checkout or a path outside it. Only a `file:` Git URL requests committed content from a local repository; a directory path is not a Git locator. A reference from one remote source to another (`extends`, `requires`, a `template` step) MUST pin a full commit or an exact npm version; an unpinned nested reference fails compilation.

A bare id MUST NOT fall back to a plugin or the index, so the source of a name never depends on what is bundled, installed, or published, and names from different sources cannot collide. `meta:templates:list` returns one `templates` list of `{ id, title, target? }`, bundled entries first, where every `id` is a valid `<template>`: a bare id, `plugin:<plugin>/<id>`, or `index:<name>`. A bundled entry always carries `target` (§23.4). A reviewed-index entry omits it, because the index does not record one; human output shows a placeholder for it and MUST NOT guess.

An unknown bare id, or another single word (letters, digits, `_`, and `-`) that is not a valid id, fails with `TemplateSourceError` kind `unknown-template` without network access. The remediation suggests the closest bundled id or `index:<name>` from the cached index, or `lando init --recipe=<id>` when the word names a bundled recipe, and always names `lando templates`. An unusable cache only removes the index suggestions. An `index:<name>` absent from the fetched index fails with kind `index-missing` and the same suggestions.

When a locator resolves to a recipe directory and the command is `apps:create`, Lando applies the implicit template whose only content is that recipe as its Lando part.

**Reviewed index.** `SourceIndex` is one JSON document maintained in a public Lando repository, where a merged pull request is the review, and published as a static file at `DEFAULT_SOURCE_INDEX_URL`. An entry carries `name`, `kind` (`template` or `recipe`), `summary`, a pinned locator (full commit or exact npm version with integrity), and the runnable digest (§23.11). Lando fetches it through `HttpClient`, caches it (`source-index`, §12.1), and uses the cached copy when it cannot get the index: a transport failure, a timeout, or an HTTP status §10.3.3 retries. An entry's pin and digest hold however old the copy is, so the cached copy is used without a warning, with two exceptions. A `trust` failure does not clear by itself, so `meta:templates:list` and the picker list the cached entries with a warning. An `index:<name>` absent from the cached copy may exist in the current index, so it fails with the fetch failure and says the cached copy lacks the name. Any other response, such as a 404 or a redirect, fails with kind `index-response` and does not use the cached copy. `--index-url` and global `sources.indexUrl` override the address. Acquired content that does not match the entry's pin or digest fails with `TemplateSourceError` kind `index-mismatch`. An index entry is not consent. Unreviewed templates are reached by their full locator; the index is not a publishing service.

A fetch waits at most 3 seconds when a cached copy or the bundled list can stand in, and 15 seconds otherwise. For `index:<name>`, a cached copy can stand in only when it has that name. When no cached copy exists to stand in, the fetch fails with `TemplateSourceError` kind `index-unavailable`. A fetch failure of either kind MUST keep the observed `reason` and give the remediation for that cause, such as the CA or proxy setting. `meta:templates:list` and the picker still offer the bundled templates when the index cannot be loaded for any reason, including an invalid document, and report one `LANDO_TEMPLATE_INDEX_UNAVAILABLE` command warning with the cause. When the caller passed `--index-url` and no cached copy stands in, they fail instead.

Version 1 of the index has `schemaVersion: 1` and an ordered `entries` array of at most 512 entries. Names follow the bare-id grammar and are unique across both kinds. Each `summary` is nonblank, single-line, and at most 512 UTF-16 code units; it is the entry's listed `title`, so it SHOULD equal the template's own `title`. Each `runnableDigest` is 64 lowercase hexadecimal characters. Reviewed publication uses the structured coordinates below. The user-entered locator grammar above also accepts shorthand, SSH, and other source forms.

- Git uses `{ kind: "git", url, commit, subdir? }`. Use a credential-free HTTPS clone URL with a repository path and a full 40-character lowercase hexadecimal commit. The URL carries no query, fragment, or encoded characters.
- npm uses `{ kind: "npm", name, version, integrity, subdir? }`. Use a registry package name and a canonical exact version. The tarball `integrity` contains `algorithm` (`sha256`, `sha384`, or `sha512`) and the corresponding lowercase hexadecimal `hex` digest.

When present, `subdir` is relative and uses slash-separated segments made of ASCII letters, digits, dots, underscores, and hyphens, with no empty segments or trailing dots. Segments also exclude Windows device names (`CON`, `PRN`, `AUX`, `NUL`, `COM0`–`COM9`, and `LPT0`–`LPT9`), case-insensitively and with any extension.

The decoder accepts at most 1,048,576 UTF-8 bytes and JSON member names of at most 64 UTF-16 code units. It reports a single diagnostic and rejects unknown fields, duplicate JSON keys, and invalid entries before exposing any lookup results. The transport MUST enforce the same 1,048,576-byte limit while reading the decompressed response body, before converting it to text. It MUST stop reading on overflow even when the response has no content length or advertises a smaller size.

Lookup takes a bare name and distinguishes an invalid name from an absent entry. Consumers use the returned locator coordinates directly and verify the runnable digest after compilation.

The bundled `redis` and `mailpit` templates are add-ons with `target: existing`: each contributes one fragment, refuses a service name the project already uses, and MUST apply without a required answer to a project with any number of services, or whose services cannot be listed offline. Bundled templates are authored under `templates/<id>/`, compiled at codegen into an embedded catalog (§17.2), and ship a `README.mdx` under §19.13. The bundled `drupal` and `drupal-cms` templates MUST generate a project whose `composer.json` sets `config.allow-plugins` entries `dealerdirect/phpcodesniffer-composer-installer` and `phpstan/extension-installer` to `true` before dependencies install, preserving other entries, requires `drupal/coder`, `phpstan/phpstan`, `mglaman/phpstan-drupal`, and `phpstan/extension-installer` as dev dependencies, and writes the default `phpcs.xml.dist` and `phpstan.neon.dist` that §8.8.10 describes, so the recipes' `phpcs`, `phpcbf`, and `phpstan` tasks work on the generated project and agree with CI and editors. They MUST honor the selected fresh-project webroot and testing choices (§8.8.16). `drupal` inherits the plugin approvals from `drupal/recommended-project`. Recipes and tasks MUST NOT change plugin trust in an existing checkout.

### 23.4 The manifest

`TemplateSource` is the only accepted author format, published from `@lando/sdk/schema` and as JSON Schema. `template.yml` decodes to it strictly; unknown keys fail with `TemplateManifestError`. Remote templates are YAML only. There is no programmatic template form.

| Key | Contract |
|---|---|
| `id`, `title`, `description`, `version` | Identity and required semver |
| `authors`, `tags`, `deprecated` | Catalog and evolution metadata |
| `target` | `new` (default), `existing`, or `either`: the modes the template supports |
| `addTo` | Project-relative parent folder for an `--add` run without a destination |
| `requires` | `lando` version range, `plugins`, and `templates` (§23.10) |
| `conflicts`, `checks`, `detect` | Relationships to other templates and to the project (§23.10) |
| `extends` | Single template parent (§23.10) |
| `questions` | Ordered question list (§23.5) |
| `values` | Named values computed from answers by expression; never asked |
| `environments` | Named step environments (§23.8) |
| `rules`, `merges` | File rendering rules and declared merges (§23.6) |
| `lando` | The Lando part: `recipe` and `fragment` (§23.9) |
| `steps` | Ordered step list (§23.7) |

A template directory holds `template.yml` at its root and the project tree under `files/`. Everything else in the directory (scripts, partials, docs, tests) stays in the template and is never copied. One repository MAY hold many templates in subdirectories.

Compilation is pure: `compileTemplateSource` has no filesystem, process, provider, or network access, and core compilation observes script and file bytes to derive digests. Manifest expressions use the §7.3.1 language over these scopes only: `answers`, `values`, `instance`, `mode` (`new` or `add`), `destination` (`name`, `path`), `template` (`id`, `version`), `host` (`os`, `arch`), and `project`. `project` is a read-only view of the project root. In a new project that is the destination; in `--add` mode it is the discovered project (§23.2) for every template applied in the run, whatever the destination. `project.landofile` is the merged authoring view of an existing Landofile: its `services` list the root layers' own services before those only an include declares, and every environment list reads as a mapping. It leaves out the fragment files that every instance in the run owns (§23.9), whether or not its step applies, so a repeat run reads what the first run read. The `when` of a `template` step and the `detect` of a required template also see that step's own fragment, because they decide whether the project still needs it. An instance the user names at a prompt is owned from the time its step runs. Reading it fails when the configuration cannot be composed offline; the helper `landofileReadable()` reports whether it can, and is true for a project with no Landofile. The file helpers `fs.exists`, `fs.isFile`, `fs.isDir`, `glob`, `load`, and `text` resolve inside the project root under the §7.3 containment and size bounds. `env`, `secrets`, and every planner or provider scope are unavailable. A template never reads the host environment.

**`addTo`.** A template whose files belong in one part of a project names the parent folder with `addTo`: a literal project-relative path, where `.` is the project root, or an expression over `project` and its helpers only. An expression that cannot be evaluated in the project fails with `TemplateTargetError` whose remediation is the same command with a `<destination>`. It MUST NOT appear with `target: new`, and a Git or index manifest that sets it fails with `TemplateManifestError`. In an `--add` run without a `<destination>`, the destination is `<addTo>/<name>` under the project root, whatever the current directory, where `<name>` is `--name`, else the template id. The resulting path is subject to the output-path rules (§23.6). An interactive run with neither a `<destination>` nor `--name` asks for the folder with that path as the default. An explicit `<destination>` always wins. A new project ignores `addTo`. A child template inherits it unless the child's `target` is `new`. The description result carries it as authored.

### 23.5 Questions and answers

`questions` is an ordered list. Each entry has `name`, `type` (the eight §8.8.5 prompt types), `message`, and optional `default`, `validate`, `choices`, `choicesFrom`, `when`, and `flag`.

- `when` is an expression over earlier answers, values, and `project`. A question whose `when` is false is not asked and takes its default, or has no value. An answer supplied for it is ignored and reported as the warning `LANDO_TEMPLATE_ANSWER_IGNORED`.
- `default` MAY be an expression over earlier answers and `project`.
- `choices` is a static list. `choicesFrom` is an expression that yields a list, or `{ source, args }` naming a plugin choice source (§23.14). An expression that yields `null` means the choices are unknown: a `select` question then accepts free text, and its supplied answer is not checked against a list. A question cannot run a command to obtain choices; this also holds for recipes (§8.10).
- A `secret` question declares no default. Its answer reaches steps as a named `secretEnv` entry or `stdin`, and files marked `secret: true` (§23.6). It MUST NOT enter the plan, the result, events, transcripts, telemetry, the journal, or Lando configuration.
- Options of a wrapped recipe that the template's `lando.recipe.options` does not map become questions with the recipe's types and defaults. A name collision with a template question is a `TemplateManifestError`.

Answer sources follow §8.10.3: explicit answers, then defaults under `--yes` or non-interactive mode, then prompts, then `InteractionRequiredError`. Explicit answers come from `--answer`, `--answers`, and per-question flags. Each root-template question is also a flag named for it (`--<name>`, or its `flag`); booleans accept `--name` and `--name=false`, and array answers accept a comma list or repetition. A question named like a dispatcher flag or an `apps:create` flag gets no flag and is answerable through `--answer` only; this is never an error. Unmapped questions of a nested template are addressed as `<step-id>.<name>` through `--answer` and `--answers`; the parent supplies mapped questions (§23.10). `meta:templates:describe` reports every answerable question's name, type, default, condition, flag, and address, so an agent can read them and supply every required input in one command.

### 23.6 Files, rendering, and merges

A `files` step (§23.7) writes a file set: a directory in the template, `files/` by default.

**Which files render.** A file is rendered only when its name ends in a template suffix. `.tmpl` selects the `lando` engine; other suffixes select the engine registered for them (§7.3.2). The suffix is dropped from the output name. Every other file is copied byte for byte. A `rules` entry `{ match, render }` overrides this for the paths its glob matches: `render: false` copies a suffixed file verbatim and keeps its name, and `render: <engine>` renders a file that has no template suffix. Rendering receives `TemplateRenderContext.vars` holding the manifest scopes of §23.4, without secrets unless the file is marked `secret: true`. The `lando` engine treats missing variables as errors. Other registered engines keep their own missing-key semantics; for example, Mustache renders a missing variable as empty text.

**Paths.** A path segment MAY contain `{{ }}` expressions. A segment that renders empty removes that file or subtree, which is how a file is made conditional by name. `rules` entries MAY also carry `when`, `mode`, `replace`, and `secret`. Symlinks in a template tree are rejected. Every output path MUST stay inside the destination after traversal and symlink resolution.

**Never overwrite.** A path that existed before the run is a conflict, and the step fails with `TemplateConflictError` and is rolled back. In `--add` mode an existing regular file whose bytes equal the finished output is already applied instead (see **Repeat runs**). `replace: true` never lifts this, and neither does an earlier merge into that file. A path created earlier in the same run MAY be replaced only by a file whose rule sets `replace: true`; an unmarked collision is a conflict. The run journal records which paths the run created.

**Refused outputs.** A file set or merge MUST NOT write a Landofile basename, `.lando.lock.yml`, `.lando.stop`, a `.lando/scripts/` path, or anything under `.git/`. In `--add` mode it also MUST NOT write a file the project's Landofile loads through a local include or tooling include, directly or through another local include. When a layer or include cannot be evaluated offline, every project YAML, JavaScript, or TypeScript path it names counts as loaded. Landofile changes belong in the Lando part (§23.9). These fail with `TemplatePolicyError` at planning.

**Merges.** `merges` declares additions to files that may already exist: `{ path, format, set }` for `json`, `yaml`, and `env`, and `{ path, format: text, block }` for a fenced managed block (§10.13) marked with the template and instance. A structured merge adds keys and appends array items that are not present. A merge that would change an existing value is a conflict (see **Merge conflicts**). YAML and JSON merges insert only the additions, through source-offset splices (§8.2.1), and preserve every other byte, including YAML comments. A JSON merge follows the file's own indentation, line endings, one-line containers, and final-newline state. Lando MUST decode the edited text and compare it with the intended value before publication, and MUST refuse a file with a number it cannot represent exactly. A merge target that does not exist is created. A merge into a file that existed before the run updates it in place and keeps its mode. A merge that changes nothing writes nothing and is reported as unchanged (§23.13). A merge MAY declare `step`, the id of an explicit `files` step. After inheritance and implicit step insertion, a merge without `step` belongs to the sole files step; zero or multiple files steps make that assignment invalid. A named assignment must resolve to exactly one files step, regardless of its condition. An implicit files step has no id and accepts only unassigned merges. Invalid or ambiguous assignments fail compilation with `TemplateManifestError`.

**Merge expressions.** Keys and string values of `set` at any depth, and `block`, MAY contain `{{ }}` expressions over the scopes of rendered files. A string that is one whole expression keeps the value's type; any other string renders to a string. A key that renders to an empty string drops its entry, and a `set` left empty by that adds nothing and creates no file. A string without `{{` is written verbatim, and outside an expression `${NAME}` and `$NAME` are ordinary text. `{{{{` writes a literal `{{`. The keys of one mapping MUST render to distinct strings, a key MUST NOT render to `__proto__`, `constructor`, or `prototype`, a value MUST render to JSON data, and a `block` MUST render to nonblank text, where a number or boolean counts as its text. An invalid expression fails compilation, and a violation found while rendering fails planning, both with `TemplateManifestError` naming the merge path. A planning error also names the step.

**Merge conflicts.** A merge that cannot be applied fails with `TemplateConflictError`. The message MUST name the entry by its key path or variable name, or the line when the file itself cannot be edited, and say why: a different value, a different kind of value, content that cannot be read, a number that cannot be kept exactly, a YAML flow collection, alias, merge key, or tag that cannot be extended in place, or an env line that is not `NAME=value`. The error MUST NOT contain an existing value or the text of an existing line, which can be a credential. When the existing content was written by the same run, the error says that the mistake is the template's. An env variable name or value that is invalid, and a text block that contains its own marker lines, fail with `TemplateManifestError` naming the step and merge.

**Repeat runs.** In `--add` mode, planned content the project already has leaves the write set: a file with identical bytes, a merge that changes nothing, a `text` block for the same template and instance whose content is the same up to line endings, an identical fragment, and an include that is already present. A file with identical bytes that the template makes executable and the project's copy is not executable by its owner is written again with the missing execute permissions added, is reported as existing with nothing added, and is named in `messages`; other mode differences are left alone. A repeat run writes only what is missing, so a deleted file or include line comes back. When nothing is missing the run succeeds and writes nothing. An existing file, fragment, or block with different content fails with `TemplateConflictError`, whose message says that the content differs and whose remediation offers moving the user's version, a different `--name` where that changes the path or block, and deleting it to take the template's version. An already-applied file is still one that planning read, so a run that writes anything rechecks it (§23.12).

**Secret files.** A file or merge marked `secret: true` MAY render secret answers. Lando writes it owner-only and refuses it with `TemplatePolicyError` when the path is not git-ignored in the destination.

Recipe support files use the same renderer (§8.8.2).

### 23.7 Steps

`steps` is an ordered list. Every step has an optional `id`, `when`, and `group`, and exactly one kind key.

| Kind | Contract |
|---|---|
| `files` | Write a file set and the merges assigned to it (§23.6) |
| `lando` | Write the Lando part (§23.9) |
| `run` | Run a command or a template script in a named step environment (§23.8) |
| `exec` | Run a command in a service of the started app |
| `task` | Run one of the app's tooling tasks with named `flags` and `args` |
| `command` | Invoke a canonical Lando command from the template-step allowlist |
| `template` | Apply another template (§23.10) |
| `gitInit` | Create a repository in the destination |
| `message` | Emit expression text and record it in the result |
| `uses` | Run a plugin step kind (§23.14) |

- A `files` step carries an object with an optional nonempty `directory` string; `files: {}` selects `files/`. A `message` step carries scalar expression text. For example:

  ```yaml
  steps:
    - id: base
      files: {}
    - id: extras
      group: project
      when: answers.extra
      files:
        directory: extras
    - message: 'Welcome {{ answers.name }}'
  merges:
    - path: package.json
      format: json
      set: { private: true }
      step: extras
  ```

- A template MAY have several `files` steps, each naming its own directory, so files can be written before and after a generator. When the list has no `files` step and the template has a `files/` directory, one is prepended. A merge-only template without a `files/` directory MUST declare an explicit `files: {}` step. It selects the default directory and contributes no files, only its assigned merges. The presence of merges does not itself cause an implicit files step to be inserted.
- When the template has a Lando part and no `lando` step, one is inserted before the first `command`, `exec`, or `task` step, else appended before trailing `message` steps.
- An `exec` or `task` step MUST be preceded by an `app:start` command step; a manifest that violates this fails compilation. A `task` step MUST NOT name a task that targets the host.
- The `command` allowlist is generated from `templateStepAllowed` command metadata (§8.3). The built-in members are `app:start`, `app:stop`, `app:restart`, `app:rebuild`, `app:open`, `app:pull`, `app:agent:skills:install`, and `app:destroy`. Plugin commands opt in through their descriptor (§23.14). Flags and args are explicit; outer input is never forwarded. Plugin installation, setup, global configuration, and `meta:*` commands are never allowed.
- `gitInit` creates the repository through Lando's bundled git implementation (§12.8), with no container and no host git. It sets the default branch and makes no commit. It is skipped, and reported as skipped, when the destination is already inside a repository.
- `message` text MUST NOT contain secrets.

A step that wants the terminal declares `interactive: true` together with `fallback`: `fail`, or an alternate command built from answers. Without a terminal (non-interactive mode, machine output, or MCP) `fail` is refused before anything is written, and an alternate command runs in its place. Steps get no terminal and closed stdin by default, so passing answers as flags to an upstream generator is the normal form.

### 23.8 Step environments and execution

`run`, `exec`, `task`, and `command` steps execute through one execution session (§22) that `apps:create` opens for the run. The session policy sets `workspaceRoot` to the destination, admits the destination and the acquired template tree as source and mount roots, denies `host-argv` and `host-shell` for every template, and resolves only the secrets the plan binds. Template execution adds no second runner.

**Step environments.** `environments` maps a name to a closed description: `type` (a Lando service type and version, such as `php:8.3` or `node:22`), optional `packages`, optional literal `environment` values, and optional `sshAgent: true`. Any other key is a `TemplateManifestError`. Lando compiles each description into a configuration-backed scratch environment (§21.4.3) owned by the session. An environment starts on first use, is shared by the steps that name it, and is destroyed when the run ends.

Inside a `run` step:

- The destination is mounted read-write at the working directory. In `--add` mode the project's `.git` directory is read-only. Nothing else from the host is mounted.
- The template directory is mounted read-only, and `script:` names a file in it. Lando provisions Bun in every step environment, so `.bun.sh` and TypeScript scripts run everywhere; a script MAY use any other interpreter its environment provides.
- Answers and values arrive as `LANDO_ANSWER_<SUFFIX>` variables and one `LANDO_INPUT` JSON value, using the §8.5.9 suffix and encoding rules. Secrets arrive only as bound.
- No SSH or GPG agent socket and no host `known_hosts` are delivered unless the environment declares `sshAgent: true` (§23.11).
- The process runs as the project user (§6.2.3), so files it writes belong to the invoking host user on every provider.
- The network is available. Per-template network rules are not part of this contract.
- A script cannot invoke Lando, apart from the existing host-proxy allowlist (§10.10). Lifecycle work is a `command` step.

`exec` and `task` steps run in the started app under that app's own configuration.

### 23.9 Lando configuration

The `lando` manifest key has two members, both optional.

- `recipe`: a locator or an inline `RecipeSource`, plus `options` mapping recipe option names to expressions. In a new project it produces the root Landofile through the same preparation and publication as `apps:init` (§8.8.7), so recipe provenance, `app:config:explain`, and `app:config:migrate` work unchanged. `--name`, else the destination basename, is the app name; in `--add` mode the app name is the project root's basename.
- `fragment`: a Landofile fragment (§7.7.2). Lando writes it to `.lando/<instance>.yml` (§23.10) and adds one `includes:` entry to the root Landofile through the comment-preserving editor (§8.2.1).

A fragment cannot carry recipe options, so template values are written into it as plain values. An expression in a fragment that reads only template scopes is evaluated when the template is applied. An expression that reads none of the template scopes is written unchanged and follows the ordinary Landofile load and planning rules, including §7.3.1 deferral. One expression MUST NOT mix the two; that is a `TemplateManifestError`. A fragment key that renders to an empty string drops its entry.

Rules:

- The layout is the same whenever a template is applied. A root Landofile comes from a recipe or from a generator; every template's own contribution is a fragment file. Nothing is merged into the root except the include line.
- In a new project with a `fragment` and no `recipe`, and in `--add` mode on a project with no Landofile layer and no `recipe`, Lando writes a minimal root holding `name`, `runtime`, and the include. In `--add` mode the name is the project root's basename, and a `recipe` on a project with no Landofile layer applies as in a new project. A project that has other layers (such as `.lando.dist.yml`) but no root Landofile gets a root holding only the include.
- When a root Landofile already exists as the `lando` step runs in a new project, because a generator produced one, the template's `recipe` is skipped and reported, and its `fragment` is still applied. The same holds in `--add` mode on a project that has any Landofile layer: the skip is reported in `messages`, and the questions for the recipe's unmapped options (§23.5) are not asked. Expressions that read such an answer get the option the project's Landofile records when it uses the same recipe, else the question's default. The result's `answers` leave it out.
- For an editable YAML root, append the project-relative fragment path at the end of `includes:`, creating the list if it is absent. If the root already has an equivalent unconditional native include for the same fragment, leave its bytes unchanged. Two literal local sources name the same fragment when they resolve to the same path against the root file's directory under the host's path rules; the comparison is lexical (no filesystem reads, symlink resolution, or case folding), so a relative, parent-relative, or absolute spelling of one file matches, and expression-valued and remote sources never match. A declaration for that path with a condition, a different kind, or different options is a conflict, including the Compose and tooling shorthands. A literal `when: true` is equivalent to an omitted condition. The editor MUST preserve existing entries, comments, and formatting and MUST refuse an edit whose source form cannot be safely preserved, including unsupported directives on `includes:`. Its verdict describes the authored root and leaves effective configuration validation and publication to the caller.
- When the root Landofile is TypeScript or uses a template directive, the editor returns a manual edit receipt with the root path, root form, and relative fragment path. Lando writes the fragment, prints the include line for the user to add, reports `included: false`, and skips the steps that need the app.
- The Lando part MUST NOT contain host code as defined by §7.9: `:host` execution sites, host-targeted readiness commands, `.lando/scripts` files, or a TypeScript layer. This holds for every source and fails with `TemplatePolicyError` at planning. A template that needs host work depends on a plugin (§23.14).
- The Lando part MAY mount a file or folder of the project, whether the template ships it or the project already has it. Containers of the app can read those files anyway, so such a mount is not host exposure. The source MUST be a literal path that stays inside the project after links are followed, including the link that a missing target would be created through; any other source is host exposure.
- The Lando part MAY contain host exposure as defined by §7.9, such as a mount outside the project. Each such item is listed in the consent prompt, requires trust (§23.11), and is recorded as approved for the project when the user consents. Until that consent item ships, a Lando part that adds host exposure fails with `TemplatePolicyError` at planning.
- A fragment MUST NOT declare `variants:`, because the variants that apply can differ from run to run and planning could not check the others. The fragment's own expressions already choose what to write. Each variant of a recipe follows the two rules on host code and host exposure.
- In `--add` mode a template MUST NOT add or change host work. Lando compares the approvals the project's host code needs (§7.9) before and after the plan. Tasks that a service type adds are resolved only when the project runs, so §7.9 alone covers a host task among them. A fragment fails with `TemplatePolicyError` when it changes what an existing host task runs or how, makes a task run on the host, or adds an event step that reaches the host, directly or through a task, a project script, a hook, or a Lando command. An event step the project already had is not the template's, even when the fragment moves it to another position in its event.
- Lando makes that comparison offline. It composes the project's declarative YAML layers and local includes as they are on disk, then again with the planned files, without evaluating TypeScript or template directives, without environment values, and without the network. Host exposure is compared the same way, and an item present only afterward falls under the exposure rules above. A project that composes before and not after fails with `TemplateManifestError`.
- When part of the configuration cannot be inspected offline (a TypeScript or templated layer, a non-local include, a tooling include, a variant that does not apply offline and sets `tooling`, `toolingDefaults`, or `events`, a layer that is a symbolic link or otherwise unreadable, or layers that do not compose), Lando adds the include only for a fragment that is self-evidently service-only: every tooling task and every event command names a literal service, no such variant declares a task of the same name, it sets no `toolingDefaults`, and no event step runs a task or a Lando command. Otherwise Lando writes the fragment, leaves the root unchanged, reports `included: false`, and adds a message naming the include line to add and why. A fragment the project already loads with identical bytes stays included. A project MUST NOT be refused only because part of its configuration is opaque.
- The `--add` checks above are defense in depth. §7.9 approval still gates host work when the project runs.
- Configuration that a step produced is not template-authored. Before `apps:create` starts an app, §7.9 applies to the whole project: an interactive run asks, and a non-interactive run without `--trust` stops before the start and names the command that approves and starts it.

### 23.10 Composition

**Inheritance.** `extends` names one parent template. Questions, values, environments, rules, and merges replace by name or path, and `{ drop: true }` removes an inherited entry. Steps replace by `id`; a child step MAY set `before` or `after` to position itself against a parent step id, and a parent step without an `id` cannot be replaced or targeted. The source composition layer consumes `before` and `after` placement metadata before ordinary step compilation. The composed step schemas exclude placement metadata; they do not define the complete authored manifest schema. Depth is bounded at three. A missing parent, a cycle, or an escape from the acquisition root fails with `TemplateManifestError`.

**Applying another template.** A `template` step names a locator, maps its questions through `answers`, and MAY set `path` and `instance`. The short form `{ id: module, template: drupal-module }` applies the named template in the same destination. A step that exposes questions needs a unique identifier without dots. The nested template's unmapped questions are asked under the step's id. A child question keeps its local name in expressions and descriptions, has no per-question flag, and uses its full address (§23.5) in diagnostics and the nonsecret answer map. Child step IDs in the plan and result carry the same step prefix. Skipping the application skips its questions and steps. Its steps run inside the parent's run, journal, and rollback.

The `answers` map on the step names child questions. A value is a prompt answer literal or a string expression evaluated in the parent's scope after its answers and values are resolved. A mapping to a nonexistent question fails compilation. Mapped answers retain their scalar and list types and are validated with their child question's rules, are not prompted, and cannot be overridden through `--answer` or `--answers`. Path answers follow the child's ordinary path resolution rules. Descriptions list the mappings on the step and expose only unmapped questions as answerable inputs. The child's questions, values, conditions, and file expressions resolve in its own scope. An inactive application evaluates no mappings; an inactive child question takes its default or has no value, as in §23.5.

Each planned step has an effective ID: its authored ID, otherwise its one-based position after implicit step insertion and composition, qualified by the application's step prefix for a nested application. Effective IDs MUST be unique within the run; a collision fails compilation. Generated IDs do not make an unnamed authored step targetable by inheritance or a named merge assignment.

**Relationships.** With no project record, a template describes its own presence:

- `detect` is an expression over `project` that is true when the template has already been applied.
- In a local template, `requires.templates` lists templates that must be present. Each is skipped when its `detect` is true, and otherwise applied first in the same run. Inheritance retains unspecified `requires` fields. A relative template locator resolves from the template that declared the list.
- `conflicts` lists templates that must be absent, judged by their `detect` and by the templates selected in the same run.
- `checks` is a list of `{ assert, message, remediation? }` over `project`, answers, values, and `instance`. A false assertion stops the run with `TemplateRequirementError`, its message, and its remediation when it declares one, before anything is written.

**Instances.** A template applied with `--add` uses `--name` when supplied. Otherwise, without asking, its instance is the template `id` when the destination is the project root, so different templates added there don't collide, and the destination basename for a subfolder. In a nested `template` step, an explicit `instance` takes precedence. Otherwise its instance question defaults to the parent instance if no child `path` is supplied, or to the basename of the child's destination if a child `path` is supplied. A defaulted parent instance may itself be its destination basename. Non-interactive execution uses the applicable default when no name is supplied. The name is the fragment file name and is available to expressions as `instance`, so one template can be applied to a project more than once. If two applied fragments resolve to the same output path, planning fails with `TemplateConflictError` before anything is written. Templates that only write files can share a name when their outputs do not conflict. Instance selection grants no approval.

**Modes.** `target` is checked against the invocation. A new project requires a destination that is missing or empty. `--add` requires `existing` or `either`. A mismatch fails with `TemplateTargetError` naming the flag that selects the other mode; for an `existing` template run without `--add`, the remediation is the complete `lando create <template> --add` command.

**Requirements.** `requires.lando` is checked first. Missing `requires.plugins` entries are detected after the plan is built (§23.12), so a template whose plan fails installs nothing. Each entry is a bare registry package name. For each missing entry, an interactive run shows the plugin trust prompt (§9.6) naming the exact resolved version, defaulting to no, installs, and continues; declining leaves both the destination and the plugins root unchanged. The prompt appears even when the package name already has a saved grant, because the template chose the package, not the user. An affirmative answer also authorizes the package's `postinstall`, and the prompt shows it. Template consent never grants plugin trust: a run with `--yes` or `--trust`, a non-interactive run, a preview, and validation install nothing and stop with `TemplateRequirementError` and the exact install command. The install refuses a version selector, a Git locator, and an existing install directory for the resolved version. After each install Lando resolves the plugin graph again and requires the installed copy to be selected and its entry to load before it offers the next plugin; that check does not change the plugins the running invocation selected (§9.7). A required plugin that is selected but failed to load is unsatisfied, not missing: the run stops with `TemplateRequirementError` whose `cause` is the `PluginLoadError` and whose remediation includes that error's, and offers no install. Installation errors pass through unchanged (§23.16). Installed plugins stay installed when a later phase fails, and a successful result lists each plugin it installed in `messages`.

### 23.11 Consent

A template from a source the user has not vouched for needs consent before any step runs.

- **Exempt sources.** Bundled templates, local paths, and templates contributed by a plugin in the `PluginTrustStore` need none.
- **What consent covers.** The runnable digest is a SHA-256 over the canonical compiled manifest, the bytes of every script a step names, the environment descriptions, the Lando part, and the runnable digests of every template it extends, requires, or applies. A full-scope consent decision binds that source identity (`provenance`, `locator`, resolved `revision`, and `runnableDigest`), target (`canonicalDestination`, `mode`, `occupancy`), resolved action fingerprint, and host exposures; its `stored` binding exists in the policy for a future host-authority receipt and has no CLI caller. For files-only templates, the action fingerprint covers the planned output files (paths, rendered flags, digests, and byte lengths), so a changed destination, answer, or file plan needs a new full-scope decision. The saved source-trust receipt below is narrower and deliberately covers any destination and answers. No stored files-only approval transfers project host authority.
- **Saved source trust.** A version-2 `TemplateConsent` receipt has `{ id, kind: "files-only-source", provenance: "git" | "index", locator, revision, runnableDigest, sourceFilesDigest, mode: "new" }`, where `id` is the SHA-256 of canonical JSON `["lando-template-consent", 2, evidence]` over the remaining fields. `sourceFilesDigest` is the SHA-256 of canonical JSON `["lando-template-source-files", 1, files]`, over the admitted output paths (the source name with `.tmpl` removed) sorted by path with each raw file's `action` (`copy` or `render`) and SHA-256 `digest`. It covers only the exact admitted, one-step files-only lane into a missing or empty destination with no trust reasons, for any destination and any answers at that source revision. It never satisfies `--approve`, and `--approve` never reads or writes receipts. A version-1 receipt file is discarded on read without rewriting it (`--revoke-all` leaves it untouched); there is no migration or cleanup command, and the next grant writes version 2. A corrupt version-2 file or newer version fails closed.
- **The prompt.** For a Git or reviewed-index template, Lando renders a bounded summary through the renderer to stderr: template identity, source identity (locator and resolved commit), destination, the planned files capped at 10 with a remaining count, and any trust reasons. It then uses `InteractionService.select` with a short message that never contains the file inventory and three choices, defaulting to Cancel: Cancel refuses with `reason: "declined"`, Approve once reports `consent: "review"` and writes no receipt, and Approve and trust this revision reports `consent: "trust"` and stores the version-2 source receipt. A cancelled or unavailable prompt never grants.

Trust reasons mark what reaches past a throwaway container holding a new directory:

| Reason | When |
|---|---|
| `existing-project` | `--add`, or a destination that already holds files |
| `app-step` | An `exec` or `task` step, which runs with the app's configuration, including its default agent |
| `ssh-agent` | An environment that declares `sshAgent: true` |
| `plugin-code` | A `uses` step or a plugin command step |
| `privileged-command` | `app:destroy` or `app:pull` |
| `host-exposure` | Host exposure in the Lando part (§23.9) |

`--yes` alone is one-time consent for a plan with no trust reasons (with or without a terminal): it never reads or writes the receipt store and reports `consent: "yes"`, even if a matching receipt exists or the store is unavailable. A plan with any trust reason requires `--trust` or an accepted terminal prompt; otherwise it fails with `TemplateConsentRequiredError` listing the reasons before anything is written. `--trust` (alone or combined with `--yes`) stores the version-2 source receipt for an admitted files-only plan with no trust reasons exactly as Approve and trust this revision does, and re-approving with `--trust` repairs any stored entry whose fields drifted for the same receipt ID. Over MCP, template approval accepts only the exact `approval.planDigest` from `meta:templates:validate` in `flags.approve`; `yes` and `trust` are not inputs, MCP never reads receipts, honors `yes`, or prompts, and an accepted elicitation never stands in for approval (§10.14). Receipts live in Lando's user configuration, never in the project, and `meta:templates:trust` (native CLI only, optional `--revoke <id-or-prefix>` accepting a full ID or unique 8+ character lowercase hex prefix, or `--revoke-all`, mutually exclusive, returning `{ receipts, revoked?, revokedId?, revokedCount? }`) lists each receipt's source and scope (`new projects, any destination`) and revokes them.

An `--add` plan for a Git or reviewed-index source always carries `existing-project`, and Lando decides its authorization without opening the receipt store: no receipt is read, matched, or written. `--trust` authorizes this run only and reports `consent: "trust-once"`. The admission check and the consent scope cover every planned file, including the ones already in place. When the project already has all of them (§23.6) the run performs no action to approve: the plan reports `approval.requirement: "exempt"` with no reasons or items, and the run ignores approval flags, does not prompt, and reports `consent: "exempt"`. The prompt lists the files the run would write. For a plan with any trust reason it offers only Cancel and Approve once.

**Exact-plan approval.** A `planned` result whose `approval.requirement` is `consent` carries `approval.planDigest`: `v1:` followed by 64 lowercase hexadecimal characters, the SHA-256 of canonical JSON `["lando-template-approval", 1, binding]`. The binding holds the source kind (`git` or `index`), the consent source identity, target, and action set from `TemplateConsentScope`, and the planned files sorted by path with each file's `path`, `action`, `effective mode`, `digest`, and `byteLength`. It excludes the presentation envelope, answers, instance, and receipt ID. Planned results with `requirement` `exempt` or `trust`, described results, refusals, and created results carry no plan digest; a trust-required or unresolved plan issues none because a digest proves plan equality, not a human trust decision. `--approve <plan-digest>` compares the supplied value with the recomputed plan's digest before any receipt lookup, `--yes` fast path, or prompt. An exact match reports `consent: "approved"` and publishes the recomputed plan under the existing destination recheck without opening the receipt store. A well-formed mismatch fails `TemplateConsentRequiredError` with `reason: "plan-changed"` and no trust reasons, without echoing either digest and without falling through to saved approvals, `--yes`, or a prompt. When the recomputed plan issues no digest, `--approve` still refuses, unless an `--add` plan has nothing left to write, and the reason names what that plan needs: `approve-not-needed` for an exempt plan, or `trust-required` with its trust reasons. A malformed digest is a `CommandInputValidationError` (`field: "approve"`, `reason: "invalid"`), and combining `--approve` with `--trust`, `--describe`, `--dry-run`, or any checkpoint flag is the same error with `reason: "conflict"`; both fail before acquisition. `--approve` never reads or writes a receipt.

### 23.12 Run lifecycle

`apps:create` runs these phases in order. Phases one through seven are provider-free and write nothing to the project, except that a real `--add` run completes an interrupted file batch in phase four (see **Publication in `--add` mode**). `--describe` stops after phase two and reports the `requires` result without enforcing it. It reads no answers file and resolves no destination.

1. Resolve the locator and acquire the source in one source session.
2. Compile the manifest with its parent and required templates.
3. Check `requires.lando`.
4. Resolve the mode, destination, and instance and inspect unfinished-run state. Mutating runs recheck the journal and inputs under the canonical app mutation lock before changing the destination.
5. Resolve answers and values, and select the templates that apply: a required template whose `detect` is true is skipped, and a `conflicts` entry that is selected or detected fails with `TemplateRequirementError`. Selection decides which questions and steps exist, so it precedes planning and also applies to `--dry-run`.
6. Build the `TemplatePlan`: the resolved step list, file inventory with digests, merges, the Lando part preview, environments, and consent items. Compute the plan digest once from the consent scope and planned files after the consent requirement is known (§23.11). Output that only an upstream generator can produce is reported as unknown. `--describe` reports the compiled declarations after phase 2 and plans nothing (§23.2).
7. Evaluate `checks`, detect missing `requires.plugins`, validate policy, and report statically known conflicts. `--dry-run` and `meta:templates:validate` stop after this phase and return the same planned result, so a preview never succeeds where the run would refuse.
8. Obtain consent. `--approve` compares the supplied plan digest first, before saved approvals, `--yes`, or prompting.
9. Install missing required plugins after their trust prompts (§23.10).
10. Verify the runtime when a step needs one.
11. Execute the steps.
12. Remove the journal and snapshot, release the lock, and return the result.

**Snapshots.** Steps work on the real destination. Before the first step and before each later step, Lando records a checkpoint of the destination in a private repository outside the project, using the bundled git implementation with the destination as its work tree. It MUST NOT read or write the project's own `.git`, index, or configuration, and it does not require the project to use git or to be clean. A checkpoint holds the files the project's ignore rules do not exclude, plus any ignored file Lando itself writes or merges into, stored privately with its mode. The journal records file modes and empty directories, which the repository does not. Nested repositories and ignored paths that steps change, such as dependency folders, are not captured. A verified managed rollback names those paths in `notRestored`.

**Ordinary user-writable destinations.** A failed or interrupted run retains its checkpoint, journal, and worktree. Lando MUST NOT roll back or replay an unfinished effect in place. Rerunning with changed inputs fails without replacing the saved run. Rerunning with the original inputs reports the retained run and the available inspection workflow. A hard interruption without a receipt remains interrupted. A failed step and a kept failure preserve the same evidence. `--keep-failed` does not grant permission to restore. `--abort` cannot undo files, delete run artifacts, or settle this run. This rule governs template run steps and their journal, not the completion of a managed-file batch described next.

**Publication in `--add` mode.** An `--add` run publishes its plan as one coordinated file batch (§12.4) under the app mutation lock on the project root, after verifying the project and destination directories again. A create never replaces a file, an update requires the content that planning read, and every Landofile layer the plan inspected (an absent layer included) and every local include it read is rechecked; a file that changed since planning fails with `TemplateConflictError`. Other project facts that `detect`, `conflicts`, `checks`, or a rendered expression read (§23.4) are planning-time observations and are not rechecked. A template update is additive and keeps the user's content, so the batch leaves no `.bak` copy after it succeeds (§12.4.1). The root Landofile is published last. When an earlier coordinated batch for the project was interrupted after it began publishing, a run without `--dry-run` completes it under the app mutation lock before it reads the project. This is the recovery any mutating operation performs before it derives a plan (§12.4.1), and it writes bytes the user already approved. `--dry-run` and `meta:templates:validate` change nothing and fail with `TemplateConflictError`, whose remediation says that a run without `--dry-run` finishes the update. An unfinished template run at the project root still blocks the invocation.

**Initial export opt-in.** Native local create can preserve an initial export checkpoint using `--checkpoint-for-export` and explicit per-entry approval. Its existing destination may receive new, publicly readable static root files only. Templates requiring answers, rendering, or private output modes are outside this opt-in path. Under the canonical app mutation lock, verify the approved initial tree and persist the bound journal before publication. A directory grant applies to an existing empty root directory itself. The initial capture MUST reject changes that would introduce descendants. An unfinished export-opted-in run retains its checkpoint and pending publication data, and permits read-only inspection and separately requested managed export. No such record grants resumption, in-place recovery, or deletion. Standalone captures and legacy runs retain their original authorization status.

**Inspection and export.** `lando create --inspect-checkpoint <destination>` verifies the entire retained initial checkpoint and lists captured paths and modes without returning contents or comparing the live worktree. A separately requested export MAY reconstruct an export-authorized checkpoint in a verified distinct new folder. It requires continuously verified destination ownership and no-replace writes. It MUST refuse an existing, redirected or ambiguous destination, a destination within the project or private run storage, and checkpoints whose completeness or export authorization cannot be verified. It never exports project Git metadata, private run metadata, excluded entries, or unauthorized protected content. The durable capture evidence must distinguish authorized entries from exclusions and protected material. Historic checkpoints without that evidence are inspectable only. Verified captured modes and empty directories are part of the exported tree. An interrupted export leaves the original files and journal unchanged. An occupied or partial output supplies no receipt and is never a destination for another write. The native `--export-checkpoint <folder-name> <destination>` command accepts a single managed folder name, with no arbitrary output path. The trusted runtime must admit the exact request through a separately enforced writer that owns both staging and the final parent. Without such a writer, refuse before transferring checkpoint contents or writing any output. The native export reader caps a request at 128 entries and 8 MiB of decoded checkpoint objects before handing contents to a writer. Public success requires a durable publication receipt. After restart the writer may return a matching retained receipt without rereading or republishing checkpoint contents. A retained pending outcome must remain unconfirmed. If the writer cannot confirm publication, report an unconfirmed outcome and preserve the evidence. Inspection remains available.

**Standalone capture.** A native local invocation may create a fresh private export checkpoint under the canonical app lock. It selects existing, owner-owned ordinary root documentation files by explicit per-file approval after the user reviews them for protected content. It rejects unclassified names, ignored entries, links, non-ordinary modes, and destinations with retained journals or snapshots. Capture verifies the snapshot before the registered journal records the selected scope and tree together. An interrupted or failed capture without a journal grants no export authority, even if private objects remain. This invocation runs no template steps and writes no project files. A standalone capture is retained for inspection and does not count as an unfinished template run.

**Linux writer admission.** The native helper exposes `checkpoint-export-serve` and `checkpoint-export-client`. Without the following provisioning, native composition stays disabled.

- Place the trusted executable at `/usr/libexec/lando/checkpoint-export`. The root-owned policy at `/etc/lando/checkpoint-export.json` names distinct non-root `brokerUid` and `clientUid` values and a shared non-root `readerGid`.
- Give the broker ownership of `/run/lando-checkpoint/socket` and `/run/lando-checkpoint/managed` under trusted directory ancestry. Use a persistent filesystem that supports directory sync and atomic no-replacement rename. The managed mount contains broker-private `state` and caller-readable `exports` on that filesystem. Present the mount read-only to the client. A volatile mount can test process restart only.
- Upgrade the client bridge and broker together when protocol outcomes change. On restart, the broker takes its lock before replacing a stale socket owned by the configured broker.

The socket grants access to the broker and its shared reader group. Both peers also authenticate the other's kernel-reported UID and GID on the request connection. Before forwarding contents, the bridge checks that the broker's output parent matches its read-only view. The broker accepts a managed child name and a bounded list of approved root files and empty directories. An approved empty directory must grant group read and traverse and have no group or other write or special mode bits. Export preserves the approved mode.

Only provision a broker for a client user ID you trust to submit exports. The broker verifies the connecting process’s operating-system identity. It cannot distinguish `lando` from another process running as that user, and it does not independently verify journal approval. If you need independent approval for each export, do not enable this broker without an additional trusted approval mechanism.

A durable receipt binds the broker's output parent and the published directory identity. A missing or changed identity means publication is unconfirmed. The storage operator must preserve the exclusive writer boundary after publication. Checking the directory identity does not verify changes to descendants made outside that boundary.

**Managed restoration.** A strictly managed destination may support recovery only when it can verify ownership and post-failure edits through each actual mutation. For a verified managed lane, a failed group restores its first checkpoint with all intervening steps and replays only the affected suffix. Abort restores the initial checkpoint under the same guarantees and tears down only resources whose ownership is verified. Ordinary inspection and export never restore a group in place or replay a step. They report verified coverage rather than treating missing paths as deleted or restored. `notRestored` describes the outcome of an attempted verified restoration only.

One run at a time is allowed per destination, serialized by the app mutation lock on its canonical path. Ordinary run snapshots are removed during supported terminal cleanup. Export checkpoints and their journals remain available for read-only inspection. After success, undoing a template is the user's own version control.

### 23.13 Results, events, and machine use

`CreateResult` (`@lando/sdk/schema`) is one union for every template source, discriminated by `status`:

- `described` (`--describe`, `meta:templates:describe`): template identity, source provenance, target, `addTo` when declared, the parent template it extends, questions with their addresses and effective flags, values, steps, checks, requirements, Lando compatibility, and the approval the source needs. A Git or index description always lists its declared output paths and actions; a bundled or local description never does, because its files depend on the answers. It carries no destination, mode, digests, or consent outcome.
- `planned` (`--dry-run`, `meta:templates:validate`): template identity and source provenance, `mode` (`new` or `add`), `project` (the canonical project root, equal to the destination in a new project), destination, instance, nonsecret answers, each file's path relative to the project root, action (`copy`, `render`, or `merge`), digest, byte length, effective mode, whether it replaced an earlier output of the same run, `existed` (whether the file existed before the run and this plan adds to it), and `added` (defined below), `unchanged` (the project-relative paths the template covers that already have its content and are not written, always an empty array for a new project), messages, the Lando block (app name, root, and fragments with their `included` state, with paths relative to the project root; `app` is absent when the name of an existing root cannot be read without evaluating it), each step's `id`, `kind`, and status (`planned` or `skipped`), and `approval`. When `approval.requirement` is `consent`, `approval.planDigest` is its exact-plan `--approve` digest; no other planned result carries one.
- `created`: the planned fields without `added`, with step status `completed` or `skipped`, `consent` (how approval was satisfied: `exempt`, `stored`, `yes`, `approved`, `trust`, `trust-once`, or `review`), and whether the app started. `stored` is a matching saved files-only source receipt; `review` is Approve once; `trust` is `--trust` or Approve and trust this revision; `trust-once` is `--trust` where nothing is saved (§23.11).

`approval` states what a run would need (`exempt`, `consent`, or `trust`, with trust reasons and items). `trust` means one-time `--yes` is not enough: an explicit trust decision (`--trust` or an accepted terminal choice) is required. It is computed without reading saved approvals or prompting. A planned `consent` approval also carries `planDigest` when the plan issues one (§23.11). `consent` records how a completed run was actually authorized: `exempt`, `stored` for a matching saved source receipt, `yes` for one-time `--yes`, `approved` when the supplied `--approve` plan digest matched the recomputed plan, `trust` for `--trust` or Approve and trust this revision, `review` for Approve once, or `trust-once` for `--trust` on a plan for which nothing is saved: an `--add` plan from a Git or reviewed-index source, or unresolved authority. Source provenance is `bundled`, `local`, or a `git` or `index` source with its credential-free URL, resolved commit, and optional subdirectory.

A planned file carries `added`, an array of lines, when it existed before the run, is a Lando fragment, or is the root Landofile. It holds only text the plan inserts. It MUST NOT contain neighboring text the user wrote, which can hold a credential: a line extended in place lists only its new characters, and a separator added to an existing line is not reported. Other new files report their path, action, and digest. `created` omits `added`.

Human output shows the same additions under the file list, bounded per file with the number of lines left out and a pointer to `--format=json`. When a run writes a root Landofile or an included fragment, human output ends with `lando start`, preceded by `cd` for a new project outside the working directory. It gives no such hint for a preview, for files alone, for a run that wrote no Lando configuration, or for a fragment the user must include by hand.

The result never contains secrets, and its only file content is `added`. Failed and rolled-back step statuses, exit codes, app URLs, a started app, and `notRestored` join the union, additively, when general step execution, starting the app, and managed restoration ship. Template errors (`TemplateSourceError`, `TemplateTargetError`, `TemplateConsentRequiredError`, `TemplateManifestError`, `TemplatePolicyError`, and the others) are published from `@lando/sdk/errors`.

The Template lifecycle scope (§3.5) publishes `pre-template-acquire`, `post-template-acquire`, `pre-template-run`, `post-template-run`, `template-step-start`, `template-step-complete`, `template-step-fail`, `template-step-rollback`, `pre-template-rollback`, and `post-template-rollback`. Step output streams through the unified sink with canonical redaction (§3.7, §8.2), on stderr in human formats.

`meta:templates:list` and `meta:templates:validate` are default-allowed MCP tools; `meta:templates:describe` and `apps:create` are exposed only through explicit `mcp.allow` or `--allow` (§10.14). MCP template tools accept bundled ids, `index:<name>`, and HTTPS Git locators, refuse local paths, and bind a relative destination to the MCP session directory; remote acquisition never uses host Git credentials. `meta:templates:validate` previews a plan and reports `approval.planDigest`; `apps:create` takes the template, destination, optional `name` and typed `answers` map, and the exact `approve` digest, and applies only files and message steps with no Lando part. There is no `yes`, `trust`, `add`, answer file, per-question flag, or terminal input: an unanswered required question fails, a consent-requiring plan without `flags.approve` fails `TemplateConsentRequiredError` with reason `consent-required`, and a bundled template is preview-only because it issues no plan digest, failing MCP apply with `caller-not-authorized`. An elicitation never stands in for template approval.

For CLI and MCP publication attempts, telemetry records the source kind (bundled, local, git, npm, archive, plugin, or index), the confirmed step kinds written (empty on failed or interrupted attempts, on interrupted-batch recovery, and when an `--add` run finds nothing to write), and the outcome. Read-only inspection (`--describe`, `--dry-run`, `meta:templates:validate`), embedded library calls, and pre-publication refusals (declined consent, policy violations, or unsatisfied requirements) emit no completion record. A template id is recorded only for bundled templates. Locators, paths, and answers are never sent.

### 23.14 Plugin extension points

| Manifest key | Contract |
|---|---|
| `contributes.templates` | Template directories shipped as data: `{ id, path, summary }`. No plugin code runs to produce them. |
| `contributes.recipes` | Recipe directories shipped as data under the same rule. This is a source of inert `RecipeSource` trees, not the removed `RecipeDefinition` runtime contribution (§8.8). |
| `contributes.templateSteps` | Step kinds: `{ id, module, summary }` implementing `TemplateStepKind` with an input schema, a pure `plan` that returns the consent description, and `run`. |
| `contributes.templateChoices` | Choice sources: `{ id, module, summary }` returning bounded choices for a question. |
| command `templateStepAllowed` | A plugin command descriptor MAY opt in to being called from a `command` step. |

Plugin step kinds and commands run as trusted host code. Apart from installing a required plugin the user approves (§23.10), they are the only way a template causes host work. Every implementation MUST pass the template-step contract suite (§13.1). A step kind MUST report what it will do through `plan`, and MUST NOT run anything in `plan`.

### 23.15 Persistence

| Name | Location | Contract |
|---|---|---|
| `template-consents` | `<userConfRoot>/template-consents.json` | Version-2 owner-only (`0600`) advisory-locked fail-closed `StateStore` bucket of `TemplateConsent` source-trust records (`{ id, kind: "files-only-source", provenance: "git" | "index", locator, revision, runnableDigest, sourceFilesDigest, mode: "new" }`) keyed by source identity hash, managed through a declared transition table and removed when empty; older-version records are discarded on read without rewriting the file |
| `template-run` | `<userDataRoot>/template-runs/<destination-key>/journal.json` | Owner-only `StateStore` bucket: plan digest, answer digest, step states, created paths, modes, and checkpoints, with a declared lifecycle for planning, step execution, kept or pending failure, active restoration, restored failure, abort, terminal cleanup, and standalone capture |
| run snapshot | `<userDataRoot>/template-runs/<destination-key>/snapshot.git/` | Private checkpoint repository; removed with its journal during supported terminal cleanup |
| `source-index` | `<userCacheRoot>/source-index.json` | Cached reviewed index with its fetch time |

`<destination-key>` is `appIdentityKey("owner", <canonical destination>)`. Journals and consents carry digests, paths, and modes, never file bytes or secrets. Read-only discovery uses `lando doctor --section template-runs` (§10.9), which also reports unreadable or newer-version `template-consents.json` files as manual warnings without exposing file contents. An older-version `template-consents.json` file is ignored silently and left unmodified by doctor, listing, and revocation; the next grant writes version 2. For an ordinary unfinished run, report checkpoint inspection when an initial checkpoint exists. Offer export only if the lane can enforce a verified distinct, absent output location and persisted capture evidence identifies excluded and protected content and authorizes export of the covered tree. Inspection and export never write a restore receipt or otherwise change the original run. The journal remains available after either operation.

The journal issues one action at a time under the canonical app lock. Each journal session acquires and owns its app lock. Callers open the session outside other app mutations. Reads and transitions enforce the same journal invariants. An inconsistent or unsupported record stops recovery and remains available for inspection. Checkpoint preparation precedes durable step intent. An active step found after lock reacquisition is interrupted. Before issuing an effect, the journal commits its intent and returns a receipt token tied to the lock session, run, revision, and action. A missing receipt leaves the same recovery target pending. The snapshot adapter must verify whether repeating or confirming that effect is safe and recheck its worktree evidence before writing. A receipt names excluded paths in `notRestored`. An error restoring covered paths leaves recovery pending.

For verified managed restoration, an explicit resume or abort request identifies the recovery scope. Recovery of captured paths requires evidence from the current lock session for the journal revision and requested scope that the worktree can be restored without overwriting post-failure edits. A fresh inspection supersedes earlier evidence. Missing, stale, inconclusive, or changed evidence leaves the journal and destination untouched. A kept failure retains its checkpoint while the caller preserves or reconciles the edits. Whole-run teardown ownership is recorded independently of the completed step prefix, so group rewind does not discard it. Terminal state blocks new execution while private snapshots are removed. Cleanup can be retried before deleting the journal.

A private checkpoint manifest covers captured paths only; omissions (including children of a captured empty tree) are not deletion evidence. Drift verification must distinguish the pre-step checkpoint, the settled post-failure worktree after step activity drains, and the current worktree immediately before restoration. An interruption without settled evidence is inconclusive.

The snapshot integration must stage ignored paths in Lando’s own write and merge set even if those paths are already tracked by the project, without consulting its Git metadata. It must account for skipped nested repositories and ignored paths. Export and verified managed restoration preserve captured modes and empty directories from the journal. A managed runtime must verify ownership before teardown and recover ownership evidence if it is interrupted after creating the app, volumes, or directory and before recording their receipts. It must test interruption after intent is durable, during a step or restoration, and after an effect succeeds but before its receipt is durable. Read-only doctor discovery uses journal identity and phase without exposing answer digests. The runtime must also project skipped steps, such as a redundant `gitInit`, into the result. The runtime must derive secret-bearing answer identity with a durable per-user keyed digest so the journal does not offer an offline guess check.

### 23.16 Errors

| `_tag` | Boundary |
|---|---|
| `TemplateSourceError` | Locator invalid, source acquisition failed (including opening the source-store session), unknown template name, reviewed index unavailable or missing the name, nested reference unpinned, or `index-mismatch`; `kind` names the cause |
| `TemplateManifestError` | Manifest missing, unparseable, or invalid, including inheritance and step-order violations; carries `issues` |
| `TemplateRequirementError` | `requires`, `conflicts`, or `checks` not satisfied |
| `TemplateTargetError` | Destination or mode does not match `target` |
| `TemplatePolicyError` | Host code in the Lando part, a refused output path, or an unsafe secret file |
| `TemplateConsentRequiredError` | Consent or trust missing, or `--approve` supplied a digest that does not match the recomputed plan (`reason: "plan-changed"`) or was used on a plan that issues no digest (`approve-not-needed`, `trust-required`); carries the trust reasons and never echoes a digest |
| `TemplateConflictError` | A file or generated fragment path conflicts, or a merge cannot be applied to existing content (§23.6) |
| `TemplateStepError` | A step failed; carries step `id`, `kind`, observed exit code, and `rolledBack` |
| `TemplateRunStateError` | An unfinished run blocks this invocation, or the run lock is held |

A failure to acquire a template source never passes through: every source-store (§12.8) acquisition failure, including session setup, becomes `TemplateSourceError` with a public `kind`. An `index:<name>` lookup against a document that cannot be decoded fails with `SourceIndexDecodeError` (`kind` `invalid-json`, `invalid-index`, or `duplicate-name`, with `issues`). Interaction (§8.10), state-store, recipe (§8.8), execution (§22.11), provider (§5.7), host-approval (§7.9), and plugin install and trust (§9.6) errors pass through unchanged. Cancellation is Effect interruption and follows the failure rule in §23.12.

### 23.17 Non-goals

- Template updates. A project does not record the template it came from, and there is no command that re-applies a newer version.
- Host execution by a template, under any consent.
- Rendering every file. Only suffixed or ruled files render.
- A staging tree or overlay. Steps work in place and snapshots provide the undo.
- Undoing service data in an existing project.
- Multiple inheritance, and a programmatic `template.ts`.
- Per-template network rules.

### 23.18 Acceptance

Conformance is proved by the template contract suite in §13.1 and by executable guides for bundled templates (§19.13). The suite MUST cover: a files-only template without a runtime; conditional questions answered entirely by flags; suffix rendering beside verbatim files that contain `{{ }}`; a generator that needs an empty directory followed by a marked replacement; `--add` with a fragment, an include edit that preserves comments, and a second instance; a failed step rolled back and resumed; `--abort` in both modes; consent stored, reused, and invalidated by a script change; every trust reason refused under `--yes` alone; and refusal of host code in a Lando part.

---
