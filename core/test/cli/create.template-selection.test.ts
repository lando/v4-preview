import { expect, mock, spyOn, test } from "bun:test";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { createBufferedRendererIO } from "@lando/renderer/io";
import * as RendererRuntime from "@lando/renderer/runtime";
import { InteractionCancelledError } from "@lando/sdk/errors";
import { appIdentityKey } from "@lando/sdk/schema";
import { InteractionService, type SelectSpec } from "@lando/sdk/services";
import { Effect, type Layer } from "effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { compiledCommandInputFromArgv } from "../../src/cli/command-input.ts";
import { createSpec } from "../../src/cli/command-specs/templates.ts";
import { PluginGraphRefresh } from "../../src/cli/plugin-graph-refresh.ts";
import * as templateFiles from "../../src/cli/templates/files.ts";
import { makeInteractionService } from "../../src/interaction/service.ts";
import { CliInvocation } from "../../src/runtime/invocation-context.ts";
import { makeLandoRuntime } from "../../src/runtime/layer.ts";

const fixture = async (beforePluginHandoff?: () => never) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "lando-template-picker-")));
  const cwd = join(root, "projects");
  await mkdir(join(cwd, "drupal-module"), { recursive: true });
  const parentFile = join(cwd, "keep.txt");
  await writeFile(parentFile, "parent content");
  // A bare bundled ID must not be reinterpreted as a directory in the invocation's cwd.
  await writeFile(join(cwd, "drupal-module", "template.yml"), "invalid: local template");

  return {
    cwd,
    root,
    contents: () => readdir(cwd).then((entries) => entries.sort()),
    parent: () => readFile(parentFile, "utf8"),
    run: async (
      args: readonly string[],
      lines: readonly string[] = [],
      tty = true,
      cancelAt?: "template" | number,
    ) => {
      const stdin = Object.assign(Readable.from(lines.map((line) => `${line}\n`)), { isTTY: tty });
      const stderr = Object.assign(
        new Writable({
          write(_chunk, _encoding, callback) {
            callback();
          },
        }),
        { isTTY: tty },
      );
      const io = createBufferedRendererIO();
      const service = makeInteractionService({ stdin, stderr });
      const selections: SelectSpec[] = [];
      let destinationPrompts = 0;
      const cancelled = Effect.fail(
        new InteractionCancelledError({
          message: "Prompt cancelled.",
          remediation: "Run lando create to retry.",
        }),
      );
      const result = await Effect.runPromise(
        createSpec.run(compiledCommandInputFromArgv("apps:create", args)).pipe(
          Effect.provideService(InteractionService, {
            ...service,
            ...(beforePluginHandoff === undefined ? {} : { confirm: () => Effect.sync(beforePluginHandoff) }),
            select: <A extends string | number | boolean>(spec: SelectSpec<A>) => {
              selections.push(spec);
              return cancelAt === "template" ? cancelled : service.select(spec);
            },
            prompt: (spec) => {
              if (spec.name === "destination" && ++destinationPrompts === cancelAt) return cancelled;
              return service.prompt(spec);
            },
          }),
          Effect.provideService(
            HttpClient.HttpClient,
            HttpClient.make((request) =>
              Effect.succeed(HttpClientResponse.fromWeb(request, new Response(null, { status: 404 }))),
            ),
          ),
          // A person at a terminal: the plain renderer, not the JSON renderer that never prompts.
          Effect.provide(RendererRuntime.layerPlainService(io)),
          Effect.provideService(PluginGraphRefresh, {
            refresh: Effect.die("unexpected plugin graph refresh"),
          }),
          Effect.provide(makeLandoRuntime({ bootstrap: "minimal" }) as Layer.Layer<unknown, unknown>),
          Effect.provideService(CliInvocation, {
            cwd,
            env: {
              ...process.env,
              LANDO_USER_CACHE_ROOT: join(root, "cache"),
              LANDO_USER_CONF_ROOT: join(root, "conf"),
              LANDO_USER_DATA_ROOT: join(root, "data"),
              LANDO_SYSTEM_PLUGIN_ROOT: join(root, "plugins"),
            },
            io,
            setExitCode: () => undefined,
          }),
          Effect.result,
        ),
      );
      return { result, destinationPrompts, selections };
    },
    [Symbol.asyncDispose]: () => rm(root, { recursive: true, force: true }),
  };
};

test("picks a bundled template, asks for a destination, and never writes into the working directory", async () => {
  await using site = await fixture();
  const before = await site.contents();
  const preview = await site.run(["--dry-run"], ["drupal-module", "site-news", ""]);
  expect(preview.result).toMatchObject({
    _tag: "Success",
    success: {
      status: "planned",
      template: { id: "drupal-module", title: "Drupal module" },
      source: { kind: "bundled" },
      destination: join(site.cwd, "site-news"),
    },
  });
  expect(preview.destinationPrompts).toBe(1);
  expect(preview.selections).toHaveLength(1);
  expect(preview.selections[0]).toMatchObject({
    choices: expect.arrayContaining([{ value: "drupal-module", label: "Drupal module (drupal-module)" }]),
  });
  expect(preview.selections[0]).not.toHaveProperty("default");
  // An add-on can't start a project, so it isn't offered here.
  expect(preview.selections[0]).toMatchObject({
    choices: expect.not.arrayContaining([expect.objectContaining({ value: "redis" })]),
  });
  expect(await site.contents()).toEqual(before);

  const explicit = await site.run(["drupal-module", "site-news", "--yes", "--dry-run"]);
  expect(explicit.result).toEqual(preview.result);
  expect(explicit.selections).toEqual([]);
  expect(await site.contents()).toEqual(before);

  const applied = await site.run(["--name", "site-news"], ["drupal-module", ""]);
  expect(applied.result).toMatchObject({
    _tag: "Success",
    success: { status: "created", consent: "exempt" },
  });
  expect(applied.destinationPrompts).toBe(0);
  expect(await site.contents()).toEqual([...before, "site-news"]);
  expect(await site.parent()).toBe("parent content");
  expect(await readFile(join(site.cwd, "site-news", "site_news.info.yml"), "utf8")).toContain("type: module");
});

test("--interactive answers template questions from piped input without a terminal", async () => {
  await using site = await fixture();
  const piped = await site.run(
    ["drupal-module", "site-news", "--interactive", "--dry-run"],
    ["piped_module"],
    false,
  );
  expect(piped.result).toMatchObject({
    _tag: "Success",
    success: { status: "planned", answers: { project: "piped_module" } },
  });
  const unattended = await site.run(["drupal-module", "site-news", "--dry-run"], ["piped_module"], false);
  expect(unattended.result).toMatchObject({
    _tag: "Success",
    success: { status: "planned", answers: { project: "site_news" } },
  });
});

test("describes without a destination and propagates cancellation without writing project files", async () => {
  await using site = await fixture();
  const before = await site.contents();
  const described = await site.run(["--describe"], ["drupal-module"]);
  expect(described.result).toMatchObject({
    _tag: "Success",
    success: {
      status: "described",
      template: { id: "drupal-module", title: "Drupal module" },
      source: { kind: "bundled" },
    },
  });
  expect(described.destinationPrompts).toBe(0);

  for (const prompt of ["template", 1] as const) {
    const cancelled = await site.run([], ["drupal-module"], true, prompt);
    expect(cancelled.result).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "InteractionCancelledError" },
    });
    expect(await site.contents()).toEqual(before);
  }
  expect(await site.parent()).toBe("parent content");
});

test("retries an occupied folder without changing the selected template and can cancel the retry", async () => {
  await using site = await fixture();
  const before = await site.contents();
  const cancelled = await site.run([], ["drupal-module", "."], true, 2);
  expect(cancelled.result).toMatchObject({
    _tag: "Failure",
    failure: { _tag: "InteractionCancelledError" },
  });
  expect(cancelled.destinationPrompts).toBe(2);
  expect(cancelled.selections).toHaveLength(1);
  expect(await site.contents()).toEqual(before);

  const corrected = await site.run(["--dry-run"], ["drupal-module", ".", "site-news", ""]);
  expect(corrected.result).toMatchObject({
    _tag: "Success",
    success: {
      status: "planned",
      template: { id: "drupal-module", title: "Drupal module" },
      source: { kind: "bundled" },
      destination: join(site.cwd, "site-news"),
    },
  });
  expect(corrected.destinationPrompts).toBe(2);
  expect(corrected.selections).toHaveLength(1);
  expect(await site.contents()).toEqual(before);
  expect(await site.parent()).toBe("parent content");
});

test.each([
  { args: ["drupal-module", "."], lines: [] },
  { args: ["--name", "drupal-module"], lines: ["drupal-module"] },
])("does not retry an explicit occupied destination: %o", async ({ args, lines }) => {
  await using site = await fixture();
  const before = await site.contents();
  const run = await site.run(args, lines);
  expect(run.result).toMatchObject({ _tag: "Failure", failure: { _tag: "TemplateTargetError" } });
  expect(run.destinationPrompts).toBe(0);
  expect(await site.contents()).toEqual(before);
  expect(await site.parent()).toBe("parent content");
});

test.each(["keep.txt", ".git"])(
  "asks again after a typed non-directory or unsafe destination: %s",
  async (refused) => {
    await using site = await fixture();
    const before = await site.contents();
    const run = await site.run(["--dry-run"], ["drupal-module", refused, "site-news", ""]);
    expect(run.result).toMatchObject({
      _tag: "Success",
      success: { destination: join(site.cwd, "site-news") },
    });
    expect(run.destinationPrompts).toBe(2);
    expect(await site.contents()).toEqual(before);
    expect(await site.parent()).toBe("parent content");
  },
);

const occupiedPickerRuns = [
  { template: "drupal-module", flags: ["--dry-run"] },
  { template: "plugin", flags: ["--dry-run"] },
  { template: "plugin", flags: [] },
] as const;

test.each(occupiedPickerRuns)(
  "does not ask again when a typed destination has an unfinished template run: %o",
  async ({ template, flags }) => {
    await using site = await fixture();
    const destination = join(site.cwd, "unfinished");
    const journal = join(
      site.cwd,
      "..",
      "data",
      "template-runs",
      appIdentityKey("owner", destination),
      "journal.json",
    );
    await mkdir(join(journal, ".."), { recursive: true });
    await mkdir(destination);
    await writeFile(join(destination, "partial.txt"), "written before the interruption");
    await writeFile(
      journal,
      JSON.stringify({
        version: 1,
        data: {
          runId: crypto.randomUUID(),
          revision: 0,
          destination,
          inputs: {
            templateDigest: "1".repeat(64),
            planDigest: "2".repeat(64),
            answerDigest: "3".repeat(64),
            mode: "new",
          },
          steps: [{ id: "files" }],
          state: { phase: "planned" },
          completed: [],
          ownedResources: [],
          notRestored: [],
        },
      }),
    );
    const before = await site.contents();
    const run = await site.run([...flags], [template, "unfinished", "site-news", ""]);
    expect(run.result).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "TemplateRunStateError", destination },
    });
    expect(run.destinationPrompts).toBe(1);
    expect(await site.contents()).toEqual(before);
  },
);

test.each(occupiedPickerRuns)(
  "does not ask again when a typed destination has a pending file update: %o",
  async ({ template, flags }) => {
    await using site = await fixture();
    const destination = join(site.cwd, "pending");
    await mkdir(destination);
    await writeFile(join(destination, "partial.txt"), "published before the interruption");
    const readJournal = mock((root: string) =>
      Effect.succeed({
        id: "pending-transaction",
        root,
        state: "committing" as const,
        stagingDir: join(root, "staging"),
        readConditions: [],
        directoryPolicy: [],
        entries: [],
      }),
    );
    const batches = templateFiles.templateBatches;
    using batchesSpy = spyOn(templateFiles, "templateBatches");
    batchesSpy.mockImplementation((...args) =>
      batches(...args).pipe(Effect.map((coordinator) => ({ ...coordinator, readJournal }))),
    );
    const before = await site.contents();
    const run = await site.run([...flags], [template, "pending", "site-news", ""]);
    expect(readJournal.mock.calls[0]).toEqual([destination]);
    expect(run.result).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "TemplateConflictError", path: destination },
    });
    expect(run.destinationPrompts).toBe(1);
    expect(await site.contents()).toEqual(before);
  },
);

test("keeps the ordinary occupancy refusal when a pending journal names another root", async () => {
  await using site = await fixture();
  const starter = join(site.cwd, "starter");
  await mkdir(join(starter, "files"), { recursive: true });
  await writeFile(
    join(starter, "template.yml"),
    "id: starter\ntitle: Starter\ndescription: A local template\nversion: 1.0.0\n",
  );

  const differentRoot = join(site.cwd, "other");
  const readJournal = mock((_destination: string) =>
    Effect.succeed({
      id: "other-transaction",
      root: differentRoot,
      state: "committing" as const,
      stagingDir: join(differentRoot, "staging"),
      readConditions: [],
      directoryPolicy: [],
      entries: [],
    }),
  );
  const batches = templateFiles.templateBatches;
  using batchesSpy = spyOn(templateFiles, "templateBatches");
  batchesSpy.mockImplementation((...args) =>
    batches(...args).pipe(Effect.map((coordinator) => ({ ...coordinator, readJournal }))),
  );

  const { result } = await site.run(["./starter", ".", "--dry-run"]);
  expect(readJournal.mock.calls).toEqual([[site.cwd]]);
  expect(result).toMatchObject({
    _tag: "Failure",
    failure: {
      _tag: "TemplateTargetError",
      destination: site.cwd,
      message: "The template destination must be a missing or empty directory, without symlinks.",
    },
  });
});

test.each([
  { flags: ["--format=json"], tty: true },
  { flags: ["--format=yaml"], tty: true },
  { flags: ["--format=ndjson"], tty: true },
  { flags: [""], tty: true },
  { flags: ["--yes"], tty: true },
  { flags: ["--no-interactive"], tty: true },
  { flags: ["--interactive", "--no-interactive"], tty: true },
  { flags: ["--interactive"], tty: false },
  { flags: [], tty: false },
])("does not ask for a template when picker input is unavailable: %o", async ({ flags, tty }) => {
  await using site = await fixture();
  const before = await site.contents();
  const run = await site.run(flags, ["drupal-module", "unwanted"], tty);
  expect(run.result).toMatchObject({
    _tag: "Failure",
    failure: {
      _tag: "InteractionRequiredError",
      message: "Choose a template.",
      remediation: expect.stringContaining("lando templates"),
    },
  });
  expect(run.selections).toEqual([]);
  expect(await site.contents()).toEqual(before);
});

test("picks only --add-compatible templates, prompts for folder with project root default, and re-prompts outside project", async () => {
  await using site = await fixture();
  const run = await site.run(
    ["--add"],
    ["drupal-module", "../outside", "web/modules/custom/site_news", "site_news"],
  );
  expect(run.result).toMatchObject({
    _tag: "Success",
    success: {
      status: "created",
      mode: "add",
      template: { id: "drupal-module" },
      project: site.cwd,
      destination: join(site.cwd, "web", "modules", "custom", "site_news"),
      files: [{ path: "web/modules/custom/site_news/site_news.info.yml", existed: false }],
    },
  });
  expect(run.selections).toHaveLength(1);
  const pickedChoices =
    run.selections[0]?.choices.map((choice) => (typeof choice === "object" ? choice.value : choice)) ?? [];
  expect(pickedChoices).toContain("drupal-module");
  expect(pickedChoices).not.toContain("plugin");
  expect(run.destinationPrompts).toBe(2);
});

test("picks the bundled plugin and collects its ordinary questions interactively", async () => {
  await using site = await fixture();
  const preview = await site.run(
    ["--dry-run"],
    ["plugin", "my-plugin", "@acme/lando-plugin-example", "provider", "interactive", "Interactive plugin"],
  );
  expect(preview.result).toMatchObject({
    _tag: "Success",
    success: {
      status: "planned",
      template: { id: "plugin" },
      source: { kind: "bundled" },
      destination: join(site.cwd, "my-plugin"),
      answers: {
        package: "@acme/lando-plugin-example",
        variant: "provider",
        cspace: "interactive",
        description: "Interactive plugin",
      },
    },
  });
  expect(preview.selections[0]).toMatchObject({
    choices: expect.arrayContaining([{ value: "plugin", label: "Lando plugin (plugin)" }]),
  });
  expect(await site.contents()).not.toContain("my-plugin");
});

test.skipIf(process.platform === "win32")(
  "an eligible export checkpoint refuses a missing plugin before the interactive install handoff",
  async () => {
    const beforePluginHandoff = mock(() => {
      throw new Error("checkpoint attempted to enter the interactive plugin handoff");
    });
    await using site = await fixture(beforePluginHandoff);
    const starter = join(site.cwd, "starter");
    const destination = join(site.cwd, "destination");
    await mkdir(join(starter, "files"), { recursive: true });
    await mkdir(destination);
    await writeFile(
      join(starter, "template.yml"),
      "id: starter\ntitle: Starter\ndescription: Checkpoint fixture\nversion: 1.0.0\nrequires:\n  plugins: ['@fixture/checkpoint-required']\n",
    );
    await writeFile(join(starter, "files", "created.txt"), "new static file", { mode: 0o644 });
    await writeFile(join(destination, "README.md"), "keep", { mode: 0o644 });

    const { result, destinationPrompts, selections } = await site.run([
      "./starter",
      "destination",
      "--checkpoint-for-export",
      "--approve-export-file",
      "README.md",
    ]);
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: {
        _tag: "TemplateRequirementError",
        message: "This template requires plugin @fixture/checkpoint-required.",
      },
    });
    expect(beforePluginHandoff).not.toHaveBeenCalled();
    expect(destinationPrompts).toBe(0);
    expect(selections).toEqual([]);
    expect(await readdir(destination)).toEqual(["README.md"]);
    expect(await readFile(join(destination, "README.md"), "utf8")).toBe("keep");
    expect(await readdir(site.root, { recursive: true })).not.toContain("data/template-runs");
  },
);
