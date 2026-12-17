import { expect } from "bun:test";
import { mkdir, readFile, readdir, realpath, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ScenarioContext } from "@lando/core/testing";
import { layer as eventLayer } from "@lando/engine/services/event-service";
import { withTemplateRunJournal } from "@lando/engine/template-run/journal";
import { makeLandoPaths } from "@lando/paths";
import { sha256Hex } from "@lando/sdk/digest";
import { appIdentityKey } from "@lando/sdk/schema";
import { PathsService } from "@lando/sdk/services";
import { layerAt } from "@lando/state-store";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Effect, Layer } from "effect";
import type { GuideCase } from "../../../scripts/guides/guide-case.ts";

async function createGitTemplate(root: string): Promise<string> {
  const repo = join(root, "starter");
  await mkdir(join(repo, "files"), { recursive: true });
  await writeFile(
    join(repo, "template.yml"),
    `id: starter
title: Starter
description: Create a readme
version: 1.0.0
questions:
  - name: title
    type: text
    message: Page title
`,
  );
  await writeFile(join(repo, "files", "README.md.tmpl"), "# {{ answers.title }}\n");
  const env = {
    PATH: process.env.PATH,
    HOME: root,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: join(root, "gitconfig"),
    GIT_TERMINAL_PROMPT: "0",
    GIT_AUTHOR_NAME: "Fixture",
    GIT_AUTHOR_EMAIL: "fixture@example.test",
    GIT_COMMITTER_NAME: "Fixture",
    GIT_COMMITTER_EMAIL: "fixture@example.test",
  };
  for (const args of [
    ["init", "-q", "-b", "main", "--template="],
    ["add", "."],
    ["commit", "-qm", "Starter"],
  ]) {
    const git = Bun.spawnSync(["git", ...args], { cwd: repo, env, timeout: 5_000 });
    expect(git.exitCode, git.stderr.toString()).toBe(0);
  }
  return Bun.pathToFileURL(repo).href;
}

const expectMissing = (...paths: readonly string[]) =>
  Effect.promise(async () => {
    for (const path of paths) await expect(stat(path)).rejects.toMatchObject({ code: "ENOENT" });
  });

const starterManifest = `id: starter
title: Site starter
description: Prepare a site and a Drupal module.
version: 1.0.0
questions:
  - name: project
    type: text
    message: Site title
steps:
  - id: module
    template: drupal-module
  - message: 'Site {{ answers.project }}'
`;

const mappedExpression = '{{ replace(lower(answers.project), " ", "_") }}';
const mappedManifest = starterManifest.replace(
  "    template: drupal-module\n",
  `    template: drupal-module\n    answers:\n      project: '${mappedExpression}'\n`,
);

const prepareStarter = Effect.fnUntraced(function* (
  context: ScenarioContext,
  manifest: string,
  answers: Record<string, string>,
) {
  const root = yield* Effect.promise(() => realpath(context.testDir));
  const starter = join(root, "starter");
  const setManifest = (text: string) => Effect.promise(() => writeFile(join(starter, "template.yml"), text));
  yield* Effect.promise(async () => {
    await mkdir(join(starter, "files"), { recursive: true });
    await writeFile(join(starter, "files", "README.md.tmpl"), "# {{ answers.project }}\n");
    await writeFile(join(root, "answers.json"), JSON.stringify(answers));
  });
  yield* setManifest(manifest);
  const invoke = (exit: number, command: string, ...args: string[]) =>
    context
      .runCli(["lando", command, "./starter", ...args, "--format=json"], {
        env: { LANDO_PROVIDER: "disabled" },
      })
      .pipe(
        Effect.map(({ exitCode, stdout }) => {
          expect(exitCode, stdout).toBe(exit);
          return JSON.parse(stdout);
        }),
      );
  return { root, setManifest, invoke };
});

export const cases: readonly GuideCase[] = [
  {
    id: "template-project-context",
    reason: "Preview and validate a missing destination without reading from the working directory.",
    tags: ["cli", "template"],
    layer: "scenario",
    timeout: 60_000,
    run: (context) =>
      Effect.gen(function* () {
        const manifest = `id: starter
title: Starter
description: Inspect the destination
version: 1.0.0
`;
        const { root, setManifest, invoke } = yield* prepareStarter(context, manifest, {});
        const occupied = join(root, "occupied");
        yield* Effect.promise(async () => {
          await mkdir(occupied);
          for (const [directory, marker] of [
            [root, "caller"],
            [join(root, "starter"), "template"],
            [occupied, "destination"],
          ] as const) {
            await writeFile(join(directory, ".lando.yml"), `name: ${marker}\n`);
            await writeFile(join(directory, "input.txt"), marker);
          }
          await writeFile(
            join(root, "starter", "files", "README.md.tmpl"),
            '{{ if fs.exists("input.txt") }}{{ text(load("input.txt")) }}{{ else }}' +
              '{{ default(project.landofile.name, "new") }}:{{ length(glob("**/*.txt")) }}{{ end }}\n',
          );
        });
        const { result: preview } = yield* invoke(0, "create", "missing", "--dry-run", "--yes");
        const { result: validation } = yield* invoke(0, "templates:validate", "missing", "--yes");
        expect(validation).toEqual(preview);
        expect(preview).toMatchObject({
          mode: "new",
          dryRun: true,
          started: false,
          files: [{ path: "README.md", action: "render", digest: sha256Hex("new:0\n") }],
        });
        yield* expectMissing(join(root, "missing"));

        expect((yield* invoke(1, "create", "occupied", "--yes")).error._tag).toBe("TemplateConflictError");
        yield* Effect.promise(async () => {
          expect((await readdir(occupied)).sort()).toEqual([".lando.yml", "input.txt"]);
          expect(await readFile(join(occupied, "input.txt"), "utf8")).toBe("destination");
          expect(await readFile(join(occupied, ".lando.yml"), "utf8")).toBe("name: destination\n");
        });

        yield* setManifest(`${manifest}target: existing\n`);
        const { error } = yield* invoke(1, "templates:validate", "missing", "--yes");
        expect(error._tag).toBe("TemplateTargetError");
        yield* expectMissing(join(root, "missing"));
      }),
  },
  {
    id: "nested-template-answers",
    reason: "Answer parent and child questions independently.",
    tags: ["cli", "template"],
    layer: "scenario",
    timeout: 60_000,
    run: (context) =>
      Effect.gen(function* () {
        const answers = { project: "News", "module.project": "site_news" };
        const { root, setManifest, invoke } = yield* prepareStarter(context, starterManifest, answers);
        const destination = join(root, "news-site");
        const { questions, steps } = (yield* invoke(0, "templates:describe")).result;
        expect(questions).toMatchObject([
          { name: "project", address: "project", flag: "project" },
          { name: "project", address: "module.project", type: "text" },
        ]);
        expect(questions[1]).not.toHaveProperty("flag");
        expect(steps[1]).toEqual({ id: "module", template: "drupal-module" });

        const create = (exit: number, ...args: string[]) =>
          invoke(exit, "create", "news-site", "--yes", ...args);
        const flags = ["--project=News", "--answer", "module.project=site_news"];
        const { result: plan } = yield* create(0, ...flags, "--dry-run");
        expect(plan).toMatchObject({
          destination,
          dryRun: true,
          started: false,
          answers,
          messages: ["Site News"],
          steps: [
            { kind: "files", status: "planned" },
            { id: "module", kind: "template", status: "planned" },
            { id: "module.1", kind: "files", status: "planned" },
            { kind: "message", status: "planned" },
          ],
        });
        const { result: validation } = yield* invoke(
          0,
          "templates:validate",
          "news-site",
          "--answers",
          "answers.json",
        );
        expect(validation).toEqual(plan);
        yield* expectMissing(destination);

        for (const [args, diagnostic] of [
          [["--answer", "other.project=name"], "other.project"],
          [["--module.project=name"], "--module.project"],
          [["--answer", "module.project=Not-Valid"], "--answer module.project="],
        ] as const) {
          const { error } = yield* create(1, "--project=News", ...args);
          expect(JSON.stringify(error)).toContain(diagnostic);
        }
        yield* expectMissing(destination);

        const { result: applied } = yield* create(0, "--answers", "answers.json");
        expect(applied).toEqual({
          ...plan,
          dryRun: false,
          steps: plan.steps.map((step: { id: string; kind: string }) => ({ ...step, status: "completed" })),
        });
        const files = [
          ["README.md", "# News\n"],
          ["site_news.info.yml", "name: 'site_news'\ntype: module\ncore_version_requirement: ^11 || ^12\n"],
        ] as const;
        expect(plan.files).toEqual(
          files.map(([path, text]) => ({
            path,
            action: "render",
            digest: sha256Hex(text),
            replaced: false,
          })),
        );
        for (const [path, text] of files)
          expect(yield* Effect.promise(() => readFile(join(destination, path), "utf8"))).toBe(text);

        const second = `${starterManifest}  - id: extra
    template: drupal-module
    when: '{{ answers.project == "News" }}'
`;
        const pair = (exit: number, name: string) =>
          invoke(exit, "create", "other", ...flags, "--answer", `extra.project=${name}`, "--dry-run");
        yield* setManifest(second);
        const { error: duplicate } = yield* pair(1, "other_news");
        expect(duplicate).toMatchObject({
          _tag: "TemplateConflictError",
          remediation: expect.stringContaining("instance"),
        });
        const { result, warnings } = yield* invoke(
          0,
          "create",
          "other",
          "--project=Blog",
          "--answer",
          "extra.project=Not-Valid",
          "--dry-run",
        );
        expect(result.answers).toEqual({ project: "Blog", "module.project": "other" });
        expect(result.steps.slice(-2)).toEqual([
          { id: "extra", kind: "template", status: "skipped" },
          { id: "extra.1", kind: "files", status: "skipped" },
        ]);
        expect(warnings).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              code: "LANDO_TEMPLATE_ANSWER_IGNORED",
              context: { question: "extra.project" },
            }),
          ]),
        );
        yield* setManifest(`${second}    instance: sidebar\n`);
        const { error: clash } = yield* invoke(
          1,
          "create",
          "other",
          ...flags,
          "--answer",
          "extra.project=site_news",
        );
        expect(clash._tag).toBe("TemplateConflictError");
        const { result: distinct } = yield* pair(0, "other_news");
        expect(distinct.answers).toEqual({
          ...answers,
          "extra.project": "other_news",
        });
        yield* expectMissing(join(root, "other"));

        for (const invalid of [
          starterManifest.replace("drupal-module", "missing-template"),
          `${starterManifest}  - id: module.1\n    message: Duplicate step ID\n`,
        ]) {
          yield* setManifest(invalid);
          const { error } = yield* invoke(1, "create", "--describe");
          expect(error._tag).toBe("TemplateManifestError");
        }
      }),
  },
  {
    id: "mapped-template-answers",
    reason: "Derive a child answer from the parent and refuse overrides.",
    tags: ["cli", "template"],
    layer: "scenario",
    timeout: 60_000,
    run: (context) =>
      Effect.gen(function* () {
        const answers = { project: "News Site" };
        const { root, setManifest, invoke } = yield* prepareStarter(context, mappedManifest, answers);
        const destination = join(root, "mapped-site");
        yield* Effect.promise(() =>
          writeFile(
            join(root, "overrides.json"),
            JSON.stringify({ ...answers, "module.project": "ignored" }),
          ),
        );
        const create = (exit: number, ...args: string[]) => invoke(exit, "create", "mapped-site", ...args);
        const { result: description } = yield* invoke(0, "templates:describe");
        expect(description.questions).toMatchObject([
          { name: "project", address: "project", flag: "project" },
        ]);
        expect(description.questions).toHaveLength(1);
        expect(description.steps[1]).toMatchObject({
          id: "module",
          answers: { project: expect.stringContaining("answers.project") },
        });
        const { result: plan } = yield* create(0, "--project=News Site", "--dry-run");
        expect(plan).toMatchObject({
          answers: { project: "News Site", "module.project": "news_site" },
          messages: ["Site News Site"],
          files: [{ path: "README.md" }, { path: "news_site.info.yml" }],
          steps: [
            { id: "1", kind: "files" },
            { id: "module", kind: "template" },
            { id: "module.1", kind: "files" },
            { id: "3", kind: "message" },
          ],
        });
        const { result: validation } = yield* invoke(
          0,
          "templates:validate",
          "mapped-site",
          "--answers",
          "answers.json",
        );
        expect(validation).toEqual(plan);
        yield* expectMissing(destination);
        for (const args of [
          ["--project=News Site", "--answer", "module.project=override"],
          ["--answers", "overrides.json"],
        ]) {
          const { error } = yield* create(1, ...args);
          expect(error).toMatchObject({
            _tag: "InvalidCliInvocationError",
            message: expect.stringContaining("Question module.project is mapped"),
            remediation: expect.stringContaining("parent questions"),
          });
        }

        yield* setManifest(mappedManifest.replace(mappedExpression, "{{ answers.project }}"));
        const { error: invalid } = yield* create(1, "--project=News Site");
        expect(invalid.remediation).not.toContain("--answer module.project");
        expect(invalid).toMatchObject({
          _tag: "PromptValidationError",
          promptName: "module.project",
          remediation: expect.stringContaining("mapping for module.project"),
        });
        for (const [invalidManifest, diagnostic] of [
          [mappedManifest.replace("      project:", "      typo:"), "module.typo"],
          [mappedManifest.replace("answers.project),", "answers.unknown),"), "module.project"],
        ] as const) {
          yield* setManifest(invalidManifest);
          const { error } = yield* invoke(1, "templates:describe");
          expect(error).toMatchObject({
            _tag: "TemplateManifestError",
            message: expect.stringContaining(diagnostic),
          });
        }
        yield* setManifest(mappedManifest.replace(mappedExpression, "{{ project }}"));
        const { error: nonscalar } = yield* create(1, "--project=News Site");
        expect(nonscalar).toMatchObject({
          _tag: "TemplateManifestError",
          message: expect.stringContaining("Mapped answer module.project"),
        });

        yield* setManifest(
          mappedManifest
            .replace("    answers:\n", "    when: '{{ false }}'\n    answers:\n")
            .replace(mappedExpression, "{{ project.missing }}"),
        );
        const { result: skipped } = yield* create(0, "--project=News Site", "--dry-run");
        expect(skipped).toMatchObject({
          answers: { project: "News Site" },
          files: [{ path: "README.md" }],
          steps: [
            { status: "planned" },
            { id: "module", status: "skipped" },
            { id: "module.1", status: "skipped" },
            { status: "planned" },
          ],
        });
        expect(skipped.answers).not.toHaveProperty("module.project");

        yield* setManifest(
          `${mappedManifest}  - id: another\n    template: drupal-module\n    instance: sidebar\n`,
        );
        const { result: mixed } = yield* invoke(0, "templates:describe");
        expect(mixed.questions.map((question: { address: string }) => question.address)).toEqual([
          "project",
          "another.project",
        ]);
        const { result: second } = yield* create(
          0,
          "--project=News Site",
          "--answer",
          "another.project=sidebar",
          "--dry-run",
        );
        expect(second.answers).toEqual({
          project: "News Site",
          "module.project": "news_site",
          "another.project": "sidebar",
        });

        yield* setManifest(
          `id: starter\ntitle: Starter\ndescription: Duplicate generated ID\nversion: 1.0.0\nsteps:\n  - id: "1"\n    message: Duplicate implicit file step\n`,
        );
        const { error: duplicate } = yield* invoke(1, "templates:describe");
        expect(duplicate).toMatchObject({
          _tag: "TemplateManifestError",
          message: expect.stringContaining('"1"'),
        });
        yield* expectMissing(destination);

        yield* setManifest(mappedManifest);
        const { result: applied } = yield* create(0, "--project=News Site");
        expect(applied).toEqual({
          ...plan,
          dryRun: false,
          steps: plan.steps.map((step: { id: string }) => ({ ...step, status: "completed" })),
        });
        expect(yield* Effect.promise(() => readFile(join(destination, "README.md"), "utf8"))).toBe(
          "# News Site\n",
        );
        expect(
          yield* Effect.promise(() => readFile(join(destination, "news_site.info.yml"), "utf8")),
        ).toContain("name: 'news_site'");
      }),
  },
  {
    id: "git-template-unfinished-run",
    reason: "Prove preview and apply leave unfinished destination state untouched.",
    tags: ["cli", "template", "git"],
    layer: "scenario",
    timeout: 60_000,
    run: (context) =>
      Effect.gen(function* () {
        const root = yield* Effect.promise(() => realpath(context.testDir));
        const locator = yield* Effect.promise(() => createGitTemplate(root));
        const destination = join(root, "project");
        const clean = join(root, "other");
        const dataRoot = join(root, "data");
        const paths = makeLandoPaths({ userDataRoot: dataRoot });
        const runs = join(dataRoot, "template-runs");
        const runDir = join(runs, appIdentityKey("owner", destination));
        const journal = join(runDir, "journal.json");
        const snapshot = join(runDir, "snapshot.git");
        const readJournal = Effect.promise(() => readFile(journal, "utf8"));
        const run = (target: string, ...flags: string[]) =>
          context.runCli(["lando", "create", locator, target, ...flags, "--format=json"], {
            env: { LANDO_USER_DATA_ROOT: dataRoot },
          });

        const preview = yield* run(clean, "--dry-run", "--answer", "title=Welcome");
        expect(preview.exitCode, preview.stdout).toBe(0);
        expect(JSON.parse(preview.stdout).result).toMatchObject({ status: "planned" });
        yield* expectMissing(clean, runs);

        yield* withTemplateRunJournal(destination, (handle) =>
          handle.start({
            inputs: {
              mode: "new",
              templateDigest: sha256Hex("fixture-template"),
              planDigest: sha256Hex("fixture-plan"),
              answerDigest: sha256Hex("fixture-answers"),
            },
            steps: [{ id: "files" }],
          }),
        ).pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.succeed(PathsService, paths),
              layerAt(paths.roots),
              eventLayer,
              PrivateFileAccessService.layer,
            ),
          ),
        );

        const original = yield* readJournal;
        for (const flags of [["--dry-run"], ["--yes"]]) {
          const result = yield* run(destination, ...flags);
          expect(result.exitCode, result.stdout).toBe(1);
          expect(JSON.parse(result.stdout).error).toMatchObject({
            _tag: "TemplateRunStateError",
            destination,
            remediation: "Preserve the project and its journal, or choose another empty destination.",
          });
          expect(yield* readJournal).toBe(original);
        }

        const created = yield* run(clean, "--yes", "--answer", "title=Welcome");
        expect(created.exitCode, created.stdout).toBe(0);
        expect(JSON.parse(created.stdout).result).toMatchObject({ status: "created" });
        expect(yield* Effect.promise(() => readFile(join(clean, "README.md"), "utf8"))).toBe("# Welcome\n");

        const described = yield* run(destination, "--describe");
        expect(described.exitCode, described.stdout).toBe(0);
        const description = JSON.parse(described.stdout).result;
        expect(description).toMatchObject({
          status: "described",
          questions: [{ name: "title", type: "text" }],
        });
        expect(yield* readJournal).toBe(original);

        const envelope = JSON.parse(original);
        const payload = "synthetic private journal payload";
        for (const [data, reason] of [
          [{ ...envelope, data: payload }, "decode"],
          [{ ...envelope, version: envelope.version + 1, data: payload }, "newer-version"],
        ] as const) {
          const unexpected = JSON.stringify(data);
          yield* Effect.promise(() => writeFile(journal, unexpected));
          const refused = yield* run(destination, "--dry-run");
          expect(refused.exitCode, refused.stdout).toBe(1);
          expect(JSON.parse(refused.stdout).error).toMatchObject({ _tag: "StateStoreError", reason });
          expect(refused.stdout + refused.stderr).not.toContain(payload);
          expect(yield* readJournal).toBe(unexpected);

          const stillDescribed = yield* run(destination, "--describe");
          expect(stillDescribed.exitCode, stillDescribed.stdout).toBe(0);
          expect(JSON.parse(stillDescribed.stdout).result).toEqual(description);
          expect(stillDescribed.stdout + stillDescribed.stderr).not.toContain(payload);
          expect(yield* readJournal).toBe(unexpected);
        }

        yield* expectMissing(destination, snapshot);
      }),
  },
];
