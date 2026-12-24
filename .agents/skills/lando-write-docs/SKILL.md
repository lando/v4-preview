---
name: lando-write-docs
description: >
  Write and edit reader-facing Lando documentation: tutorials, how-to guides,
  explanations, reference pages, recipe READMEs, and their executable-guide
  fixtures and coverage metadata. Use for documentation work under docs/**
  and recipes/**/README.mdx. Do not use for normative architecture or behavioral
  specifications, spec/**, RFCs, ADRs, implementation plans, issue/PR descriptions,
  changelogs, or marketing. Markdown format or the word "docs" alone does not
  make a task eligible. For mixed tasks, apply this skill only to the
  documentation portion.
---

# Write Lando docs

## Scope

Apply this skill to reader-facing documentation, including contributor documentation and architecture explanations, not normative specifications, design decisions, or implementation plans. Artifact purpose determines scope, not its audience, subject, or Markdown format.

Determine scope per artifact. In mixed tasks, do not carry these editorial rules into specification work. Reading a specification as source material does not make that specification subject to this skill.

If loaded for an excluded task, stop applying it and follow the artifact's existing conventions. For documentation within scope, this is the editorial source of truth; do not invent a parallel style guide.

This is an editorial acceptance contract, not a replacement for repository instructions or a second documentation system. [Examples and page patterns](examples.md) support this contract; use the [review checklist](review-checklist.md) for detailed acceptance review. [Supporting reading](references.md) is optional, not required reading for every task.

Help a capable developer who is new to this part of Lando succeed without guessing. Write as an experienced colleague explaining something clearly, not as a changelog, architecture inventory, marketing page, or compressed list of implementation facts.

Optimize for fewer unanswered reader questions, not fewer words. Preserve technical distinctions, caveats, prerequisites, and failure behavior. Plain language is not permission to make a stronger claim than the evidence supports.

Voice: concrete, command-first, little ceremony. Sound like someone who ships Lando, not a blog. Do not copy Lando 3 product facts.

## Fail if

Any of these fails the page. Rewrite that item. Do not ship.

- Em dash (`—`) or en dash (`–`) in user-facing prose, including ranges written in words (literal glyphs in code spans are fine). Use a comma, period, parentheses, or "to". An en dash that only joins two identifiers in a table, such as `US-483–US-489`, stays. The Bad specimen in [examples.md](examples.md#bad) illustrates the ban
- Throat-clearing: "In this guide we will", "In this document we will", "It's important to note", "Let's explore"
- Marketing adjectives: robust, seamless, leverage, comprehensive, utilize, empower, unlock, cutting-edge, "Simply just easily"
- Machine-voice filler: delve, journey, landscape, tapestry, "not just X but Y", "Whether you're"
- A link from a docs guide to another published guide or recipe page that is not a relative `.mdx` source path. Write `./php-security-updates.mdx`, `../config/offline-dev.mdx`, or `../../../recipes/lemp/README.mdx`. The docs build uses its page inventory to publish these links at the real route. A tracked repository folder links to GitHub source, not to a documentation page. See `docs/contributing/guide-authoring.md#link-to-a-guide-or-recipe` for the link contract
- First-person-plural lecture ("we will now")
- Invented CLI output, `...`, "output omitted", or empty `<Inspect output />` sold as a transcript
- Harness placeholders shown as captured output: `expected exit 0`, `event "…" observed`, `command output`
- User told to start Traefik by hand
- Feature stubbed as unavailable when the product does the thing
- A workaround for Lando behavior that no open issue reproduces on current `main`. Reproduce the failure in an isolated temp app first. If it reproduces, link the issue and add a hidden tripwire step. If it does not, drop the workaround
- A step where the reader moves, copies, or edits files inside a container, or skips a project's own setup (`--no-scripts`), to finish what a Lando command started. Fix the product, or check that the upstream tool needs it and say why on the page
- Default provider implied as Docker. Default is `lando` (managed Podman)
- User page leaks CI/NDJSON/`LANDO_TEST_*`/job names
- More than one dominant Diátaxis type on a content page (tutorial / how-to / reference / explanation). A landing page or README may route to several forms
- On how-to and tutorial pages only: essay or architecture before the first runnable step
- On how-to and tutorial pages only: numbered list that is not a sequence you can run
- On how-to and tutorial pages only: heading that does not name the action or the command
- Install, start, or config with no verify command (how-to / tutorial)
- A guide teaches an app install that no `layer="e2e"` scenario runs anywhere in the docs tree (`guide.install.e2e-coverage`)
- A guide shows a container command in a prose shell fence that no e2e step on the same page runs with the same argv, and the fence has no waiver (`guide.container-command.e2e-coverage`). Do not add baseline entries
- Copied Lando 3 product facts (recipes-as-the-product, Drupal 9 first-app, Docker-as-default, start Traefik)

## Before you write

Establish target page(s), mode (audit / revise existing / write new), reader, one concrete goal, assumed knowledge, and allowed files and changes. If these can be inferred reliably, state your assumptions and proceed. Ask only when an unresolved choice would materially change the result. Do not invent a persona, command, feature, default, or product guarantee.

1. Read applicable repository instructions, the target pages, their navigation context, and a few neighboring pages. Inspect implementation, tests, command metadata, or examples for behavioral claims you will change. Record the revision reviewed.
2. Identify generated pages. Do not hand-edit generated reference output as a durable fix; update its authoritative metadata/template and regenerate only if authorized. If that source is outside scope, report the needed change.
3. Keep a short working evidence list: claim, source, and status (verified / inferred / unverified). Do not paste this list into user documentation. Do not copy secrets or private environment details into examples.
4. Write a one-sentence editorial brief: "For [reader], this page helps them [goal], assuming [starting knowledge/state]." Choose the dominant page form using [page patterns](examples.md#page-patterns).
5. Name the reader: application developer, plugin author, contributor, or operator; distinguish user and CI material. User pages get the Lando voice. CI pages stay dry and stay out of the user path. Keep user onboarding, plugin development, contributor setup, and CI operations visibly separate.
6. Before line-editing, fix the order. List what belongs on this page, what should move or be linked, and what must remain because the next action depends on it. Do not delete useful content merely because it is advanced. Avoid changing URLs, anchors, public identifiers, or navigation without considering existing links.
7. If you show a command: run it safely with isolated Lando roots and paste the real transcript, or show the command only (prose + fences). Do not invent stdout. Do not write `TODO: capture` on a user page. Never run destructive, account-changing, costly, or production actions just to validate prose without authorization.
8. If a path is not up yet, say what *does* work. Do not stub.

## Voice

You, not we. Imperative steps. Contractions in guides.

H1 is the goal or question. First body sentence is the outcome or direct answer, then the minimum context needed to use it. Do not open with implementation machinery unless this is an implementation explanation.

Humor, if already appropriate, is at most one line next to a real command. Do not add decorative analogies, forced friendliness, or jokes. The fail-if list above is this contract's own word list. The goal is clarity, not a stylized voice.

Brand shows up in the writing, not as slogans: easy path, full stack when you need it, plugins without starting over, app-level DX.

| Do | Don't |
| --- | --- |
| Second person (`you`) | Third institutional voice |
| Direct and concrete | Marketing fluff |
| At most one earned aside | Forced jokes or meme spam |
| Honest about limits | Fake perfection |
| Confident recommendation | Endless hedging |

- Name the actor and action: "Lando saves…", "The command reads…", "You can…". Avoid noun piles and unexplained passive constructions.
- Prefer ordinary verbs: use, run, read, save, change. Keep exact technical terms where they carry necessary meaning.
- Introduce an unfamiliar term through its purpose before relying on it. Use one name for one concept; do not vary terminology for elegance.
- Keep most sentences focused on one main idea. Split overloaded sentences, not every sentence. Do not impose a rigid word count or reading-grade target.
- Give each paragraph one reader question to answer. Use causal connections: "Because…", "After…", "This means…" only when they explain a real relationship.
- Use prose for explanation, numbered steps for order, bullets for a genuine set, and tables for comparable fields. Do not turn all prose into bullet fragments.
- Remove empty introductions, repeated summaries, and sentences that only restate the heading.
- When several guides would repeat the same caveat (for example fallback ports), state it once in the guide that owns that topic and link that section from the others instead of restating it.
- Avoid promotional adjectives and unsupported absolutes. Do not call a task "easy", "obvious", "just", or "simple". Explain it.

### Sound like a person

Machine-sounding prose costs reader trust even when every fact is right. Before shipping, read the page aloud and fix what drones.

- Vary sentence length and openings. Three sentences in a row with the same shape read as generated.
- Say the thing once. Cut sentences that restate the previous one, recap the section, or announce what comes next.
- Do not pad with lists of three when you have one or two real items.
- Hedge once, where the evidence is uncertain, not on every claim.
- Use specific nouns from the page (`appserver`, `version.php`) instead of abstractions ("the component", "your environment").
- Prefer a period to a semicolon chain or a dash. Short declarative sentences are fine.

Preserve important distinctions such as host versus container, application user versus contributor, configured versus running, and successful command completion versus verified working behavior. Explain a distinction with a small controlled example when prose alone is unclear.

### Jargon

Use consistently: Landofile, app, service, recipe, tooling, plugin, proxy / routing, provider.

| Prefer | Instead of |
| --- | --- |
| config file / Landofile | "orchestration manifest" |
| start the app | "bootstrap the runtime" |
| run inside the service | "exec into the containerized environment" |
| rebuild | image/layer essays unless that is the topic |

When the task provides no narrower reader, assume git + terminal and a goal of getting the app running, without requiring a Docker course. If the page is advanced, say so in one line, then proceed.

## Page shape

Put the happy path near the top of task-oriented pages. After a short orientation and essential prerequisites, give the shortest complete recommended path to a working result and its success check. Do not make readers traverse an architecture overview, all available options, or troubleshooting before their first success. Put alternatives, deeper explanations, and uncommon failures afterward or behind useful links. Keep required platform/provider decisions and safety warnings before the action they affect; "happy path first" never means hiding a prerequisite or risk. For explanation and reference pages, put the direct answer or most useful lookup first instead of inventing a quickstart.

For a procedure, use this pattern when relevant: Goal → prerequisites → action → expected result → recovery → next useful step. This is a reasoning pattern, not six mandatory headings. A short task may need only a paragraph and a command.

For every meaningful action:

- State where it happens: host/container/VM, shell, directory, file, or UI. Near the top of a how-to, say once where commands run ("Run the commands from the app directory on your host"), then flag each step that runs elsewhere, such as `lando exec <service> -- ...` inside a container.
- Keep a permission change the app genuinely needs as an ordinary step, such as making Laravel's `storage` writable. Behind a symptom, keep a fix that only works around a Lando-owned path, so readers do not apply it blindly.
- When the page depends on recipe options, say the `recipe:` block stays in the Landofile while the reader adds or replaces services.
- Tell the reader what to create, save, replace, or run. A code block alone is not an instruction.
- Define placeholders and distinguish example values from literal required values.
- Put branch conditions before the branch. Readers should not run a generic instruction before discovering that their platform is an exception.
- Put destructive effects, costs, permissions, or irreversible consequences before the action.
- Show a verified observable result, or describe the expected state when output varies.
- Explain what the result means and what it enables next.
- Address the most likely relevant failure with a symptom, diagnosis, and next action. Do not attach a giant troubleshooting catalogue to every step.

Prefer one complete, coherent example over several disconnected fragments. Keep names, paths, versions, and configuration consistent across steps. Show enough context to place a snippet correctly; do not pretend omitted required setup is optional.

Headings reveal the question or task. On task-oriented pages, name the action or command (`Start an app`, `lando start`). Avoid vague headings such as "Overview" when a specific heading would help navigation.

When a knob has a flag, show YAML and CLI in one glance.

### Frontmatter

Outcome-oriented descriptions.

- Good: `Start an app and open its local URL.`
- Bad: `This document provides comprehensive information regarding...`

Guide MDX frontmatter is `GuideFrontmatter`: `id`, `provider` / layer, `timeout`, `tags`, optional `platforms`, `defaultLayer`.

## Product truths

- Default provider is `lando` (managed Podman). Do not change it to make a screenshot easier.
- The committed runtime-bundle manifest pins real published release assets, so default `lando setup` completes end-to-end. Do not tell readers it fails against placeholder bundles; `LANDO_RUNTIME_BUNDLE_MANIFEST` exists only for testing unpublished local bundles.
- Supported Linux fallback after default setup fails: `lando setup --provider=docker` (working system Docker) or `LANDO_PROVIDER=docker`. Not "advanced users who prefer Docker."
- Lando starts the proxy. Do not tell users to launch Traefik.
- Installers, `get.lando.dev`, and signed multi-platform releases that are not up stay not up. Do not un-stub them.
- Before telling readers to install a PHP extension that a CMS requires, check whether the stock PHP image already loads it (`PHP_COMMON_EXTENSIONS`). If not, use `extensions:` on the PHP service (`docs/reference/php-extensions.mdx` lists the names). Teach a `build.artifact` install only for an extension that list lacks.
- Change one MySQL or MariaDB server option with `cnf:`, or one PostgreSQL setting with `conf:`, not a mounted option file or `extraArgs`. Profile PHP with `xhprof: true` and `type: xhgui`, not a Composer package or a prepended file.
- Single-command CLI tooling tasks in guides (`drush`, `wp`, `typo3`) set `wrapper: true` so `--help` and `--version` reach the tool instead of Lando. Mirror the key in the fixture.
- Never hand file ownership back with host-expanded `chown $(id -u):$(id -g)` or run tools with `lando exec --user <host uid>`. On rootless Podman, container root already maps to the host user, so both break. Where Lando realizes a project user, the service's writes already belong to the host user; elsewhere, link `docs/guides/services/file-ownership.mdx` instead of teaching your own chown.
- Recipe READMEs (`recipes/<id>/README.mdx`) are executable-guide-valid and feed scaffold README generation. Drupal's e2e smoke is richer than drupal-cms. Do not flatten it.

## Transcripts

Examples are the product. Copy-pasteable. Minimal first. Then one richer variant.

Public captured output must be a real isolated-home transcript, or the page must not claim captured output.

When `provider: test` cannot produce real stdout (it does not boot containers):

- Prose + fences **outside** `<Scenario>`, or
- An e2e public transcript.

Do not invent stdout. Do not write `TODO: capture` on a user page.

Never empty `<Inspect output />`. Never hand-edit `dist/transcripts/**` or `test/scenarios/generated/**`. Site hide-logic (`is-placeholder.ts`) is a safety net, not a license to ship stubs.

## Surfaces

| Need | Put it here |
| --- | --- |
| User how-to | `docs/guides/<area>/<id>.mdx` |
| Recipe walkthrough + scaffold README | `recipes/<id>/README.mdx` |
| Flags, schemas, inventories | `docs/reference/**` (generated: do not hand-edit) |
| Durable authoring rules | This skill. Not planning notes. |

Guides are task-oriented and opinionated. Reference is inventory-oriented and dry.

## Executable guides are Markdown first

Prose carries meaning. Components only execute: `<Run>`, `<Verify>`, `<Cleanup>`, `<UseFixture>`, `<Inspect>`, `<Inline>`.

- Never pack sentences into `display` / `reason` / `value`.
- `<Variable>` only if `{{name}}` is consumed. Short display. Never a sentence.
- Illustrative commands are fences **outside** `<Scenario>`. Inside a scenario, a command goes through `<Run command>` (lint: `guide.shell-fence`). `<Run shell>` is not implemented yet and fails when the scenario runs.
- A scenario must do something. Vars-only / documentation-only scenarios are banned.
- `render={false}` marks a test-only scenario: a test readers should not see. `reason` at least 8 chars.
- Litmus: strip every JSX tag. What remains is still a guide.

A guide has to document and demonstrate. Every step and claim on the page must run in an executable scenario. Planned config (`lando app:config`) does not prove a login, a request, or a seeded row; those need `layer="e2e"`, and `@smoke` when they should gate every pull request (pull-request CI runs every non-e2e scenario on Linux x64 and Windows x64, plus Linux x64 `@smoke` e2e scenarios and affected guides' Linux-eligible untagged e2e scenarios with authored timeout <= 10 minutes and no nightly-only host setup, falling back to `@smoke` only with a notice when more than 6 eligible extra scenarios are affected; nightly runs every e2e scenario). To prove a routed URL answers through the proxy, run `lando start --format=json` in a hidden step and match the service's entry in `checks` (`"verdict":"ready"`); never scrape the progress lines `lando start` prints on stderr. When the page documents a limitation or workaround that an open issue tracks, add a hidden tripwire step that asserts the limitation still holds and names the issue in its `reason`, so the fix turns the guide red instead of leaving it stale. Steps that should still run but not appear to the reader go in `<Hidden reason="...">` (`reason` at least 8 characters). Hidden steps execute; they are excluded from public transcripts and the rendered page. `render={false}` hides an entire scenario the same way. If a claim cannot run in CI, do not put it on the page.

A feature's home guide owns every test that drives Lando through its CLI or library API for that feature, including edge cases and regressions the page never mentions. Put an edge case of a flow the page shows in a `<Hidden>` step of that scenario, and a flow the page does not teach, such as a regression for a reported bug, in a `render={false}` scenario. A hidden step must not change what the visible steps show: a reader who runs only the visible steps gets the result the page describes. Each feature has one home guide; other pages that teach it link there instead of repeating its tests. Hidden steps and test-only scenarios are tests, not content: never trim them to tighten a page. Tests that call internal modules directly stay in the owning package's `test/` tree.

Keep declarative checks in MDX. For TypeScript checks, put `<stem>.cases.ts` beside the guide or use `README.cases.ts` in the recipe or template folder. Follow `docs/contributing/guide-authoring.md#write-a-test-only-case-in-typescript` for the typed `cases` array and rerun command.

Fixtures: `docs/guides/<guide-id>/fixtures/<name>/`. Every dir must be referenced by `<UseFixture>`.
When a guide starts from `lando init --recipe`, generate its fixture `.lando.yml` from a `recipe-fixture.yml` spec instead of copying init output: `docs/contributing/guide-authoring.md#derive-a-fixture-from-a-recipe`.
When a fixture file mirrors a code block on the page, mark the fence with `fixture="<name>/<path-inside-fixture>"` so lint keeps them identical.
Do not override the recipe or service configuration under test in a fixture, including disabling routes, unless the override is the subject of the scenario.
New or edited fixture Landofile: record it in the golden corpus with `UPDATE_GOLDEN=1 bun test landofile/test/pipeline/golden-corpus.test.ts`, commit the digest change, and run `bun run test:selection guide-fixtures` (local guide gates do not run it, though CI runs it in `guide-scenarios-linux-x64-runner`). A deliberately invalid fixture also carries `# lando-lint: expect-invalid <reason>` on line 1; no test keeps a hand-edited list. Steps: `docs/contributing/guide-authoring.md#register-a-new-fixture`.

Test provider does not boot real containers. Prefer `app:config`, lint, init, modeled events. `exec` needs stubbed exec or e2e. Zero-scenario guides are valid for host-bound topics.

Do not extend Variable-display trees. Rewrite them.

See the illustrative [executable guide shape](examples.md#executable-guide-shape).

## Coverage

1. When the guide is a feature's home, an entry in `scripts/guides/home-guides.ts` naming the guide and the source paths it covers. Add the entry only after a scenario in the guide exercises those sources; a page that only mentions the feature in prose is not its home.
2. `Shipped` row in `docs/guides/INDEX.md`.
3. `bun run check:guide-coverage`.

## Verification

Before calling a guide's app install verified, run the covering `layer="e2e"`
scenario on the default `lando` provider (managed Podman), including cleanup.
Passing structural lint or a test-provider scenario does not verify the install.

```bash
bun run lint:guides
bun run dev:guides docs/guides/<path>.mdx --once
bun run test:affected
bun run check:guide-coverage
bun run check:public-transcripts
```

`bun run test:affected` lists the home guides your change selects and whether each scenario variant will run; add `--run` to run them.

If static tests string-match guide phrases, update the test or restore the required phrase.

## Acceptance and delivery

Run a technical pass and an editorial pass separately using [review-checklist.md](review-checklist.md). Build/link/lint success does not prove usability or factual completeness. Record PASS / NEEDS REVISION / UNVERIFIED for purpose, starting state, sequence, actionability, observability, recovery, terminology, scope, prose, and truth, each with a concrete location or reason. Treat unverified as different from incorrect. Fix consequential issues before declaring completion.

For audit mode, return prioritized findings with exact locations, reader impact, and proposed correction; do not change files. For revision/new-page mode, return the finished content or authorized patch, reader-facing changes, content moved or preserved and why, sources and checks (passed, failed, not run), and remaining factual questions or scope blockers.

Do not claim repository-wide improvement from one page. Pilot this contract on a small set, inspect the before/after result, and expand only after the pattern works.

See [examples and page patterns](examples.md), including the [quick invocation](examples.md#quick-invocation), for reuse.

## Authority

This skill is the durable authoring contract. Planning notes may be deleted. Do not leave user-facing rules only in planning material.
