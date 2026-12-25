import { describe, expect, test } from "bun:test";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Readable, Writable } from "node:stream";
import { InteractionRequiredError } from "@lando/sdk/errors";
import type { PromptBatchOptions, PromptSpec } from "@lando/sdk/schema";
import type { ConfirmSpec, InteractionServiceShape, PromptAnswers, SelectSpec } from "@lando/sdk/services";
import { Effect } from "effect";

import { makeInteractionService } from "../../src/interaction/service.ts";
import { getRecipeCatalog } from "../../src/recipes/catalog.ts";
import { initAppWithOwnerOnlyFileAccess as initApp } from "../_support/private-file-access.ts";

const scriptedStdin = (lines: ReadonlyArray<string>): NodeJS.ReadableStream =>
  Readable.from(lines.map((line) => `${line}\n`));

const capturingWritable = () => {
  let text = "";
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      text += chunk.toString();
      callback();
    },
  });
  return { stream, text: () => text };
};

// Forcing mode:"interactive" lets scripted stdin drive the real line engine without a real tty.ReadStream.
const serviceBackedInteraction = (
  stdin: NodeJS.ReadableStream,
  stdout: NodeJS.WritableStream,
  stderr: NodeJS.WritableStream,
): InteractionServiceShape => {
  const service = makeInteractionService({ stdin, stdout, stderr });
  return {
    ...service,
    isInteractive: Effect.succeed(true),
    promptAll: (specs: ReadonlyArray<PromptSpec>, options?: PromptBatchOptions) =>
      options === undefined
        ? service.promptAll(specs, { mode: "interactive" })
        : service.promptAll(specs, { ...options, mode: "interactive" }),
    confirm: (spec: ConfirmSpec) => service.confirm({ ...spec, mode: "interactive" }),
    select: <A extends string | number | boolean>(spec: SelectSpec<A>) =>
      service.select({ ...spec, mode: "interactive" }),
  };
};

const fakeInteraction = (answersByName: Readonly<Record<string, string>>) => {
  const calls: Array<{ specs: ReadonlyArray<PromptSpec>; options?: PromptBatchOptions }> = [];
  const interaction: InteractionServiceShape = {
    id: "test-recipe-selection",
    isInteractive: Effect.succeed(true),
    prompt: () => Effect.die("Unexpected prompt"),
    promptAll: (specs, options) =>
      Effect.sync(() => {
        if (options === undefined) calls.push({ specs });
        else calls.push({ specs, options });
        const out: Record<string, string> = {};
        for (const spec of specs) {
          const explicit = options?.answers?.[spec.name];
          out[spec.name] = explicit ?? answersByName[spec.name] ?? String(spec.default ?? "");
        }
        return out as PromptAnswers;
      }),
    confirm: () => Effect.succeed(true),
    select: <A extends string | number | boolean>() => Effect.succeed("" as A),
    secret: () => Effect.die("Unexpected secret"),
  };
  return { interaction, calls };
};

const repoRoot = resolve(import.meta.dirname, "../../..");
const cliEntry = resolve(repoRoot, "core/bin/lando.ts");

interface RunResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

const withTempCwd = async <T>(run: (dir: string) => Promise<T>): Promise<T> => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "lando-init-recipe-")));
  const previousDataRoot = process.env.LANDO_USER_DATA_ROOT;
  process.env.LANDO_USER_DATA_ROOT = join(dir, "lando-data");
  try {
    return await run(dir);
  } finally {
    if (previousDataRoot === undefined) Reflect.deleteProperty(process.env, "LANDO_USER_DATA_ROOT");
    else process.env.LANDO_USER_DATA_ROOT = previousDataRoot;
    await rm(dir, { recursive: true, force: true });
  }
};

interface RunOptions {
  readonly stdin?: string;
}

const runCli = async (
  args: ReadonlyArray<string>,
  cwd: string,
  options: RunOptions = {},
): Promise<RunResult> => {
  const proc = Bun.spawn({
    cmd: [process.execPath, cliEntry, ...args],
    cwd,
    env: { ...process.env, LANDO_USER_DATA_ROOT: join(cwd, "lando-data") },
    stdout: "pipe",
    stderr: "pipe",
    stdin: options.stdin === undefined ? "ignore" : "pipe",
  });
  if (options.stdin !== undefined && proc.stdin !== undefined) {
    const writer = proc.stdin;
    writer.write(options.stdin);
    writer.end();
  }
  const [exitCode, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  return { exitCode, stdout, stderr };
};

const sortedRecipeCatalog = () =>
  [...getRecipeCatalog()].sort((left, right) =>
    left.title.localeCompare(right.title, "en", { sensitivity: "base" }),
  );

describe("lando init — interactive recipe selection (US-031 AC1)", () => {
  test("subprocess: scripted stdin picks recipe by id then answers prompts", async () => {
    await withTempCwd(async (dir) => {
      const scriptedStdin = "empty\nci-empty-app\n";
      const result = await runCli(["init", "--interactive"], dir, { stdin: scriptedStdin });
      expect(result.exitCode).toBe(0);
      expect(result.stderr).toContain("Pick a recipe");
      expect(result.stderr).toContain("Empty Landofile");
      expect(result.stdout).not.toContain("Pick a recipe");
      expect(result.stdout).toContain("Created ci-empty-app at");
      expect(await Bun.file(join(dir, ".lando.yml")).exists()).toBe(true);
      expect(await Bun.file(join(dir, "server.js")).exists()).toBe(false);
    });
  });

  test("subprocess: scripted stdin picks recipe by index", async () => {
    await withTempCwd(async (dir) => {
      const emptyIndex = sortedRecipeCatalog().findIndex((entry) => entry.id === "empty") + 1;
      const scriptedStdin = `${emptyIndex}\nidx-pick-app\n`;
      const result = await runCli(["init", "--interactive"], dir, { stdin: scriptedStdin });
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain("Created idx-pick-app at");
      expect(await Bun.file(join(dir, ".lando.yml")).exists()).toBe(true);
      expect(await Bun.file(join(dir, "server.js")).exists()).toBe(false);
    });
  });

  test("subprocess: index 1 picks the first listed recipe", async () => {
    await withTempCwd(async (dir) => {
      const first = sortedRecipeCatalog()[0];
      expect(first).toBeDefined();
      const scriptedStdin = "1\nfirst-app\n";
      const result = await runCli(["init", "--interactive"], dir, { stdin: scriptedStdin });
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain("Created first-app at");
      const landofile = await Bun.file(join(dir, ".lando.yml")).text();
      expect(landofile.match(/^recipe:\n {2}id: ([^\n]+)$/m)?.[1]).toBe(first?.id);
    });
  });

  test("service-backed prompter: invalid recipe re-prompts and then accepts a valid one", async () => {
    await withTempCwd(async (dir) => {
      const stdout = capturingWritable();
      const stderr = capturingWritable();
      const interaction = serviceBackedInteraction(
        scriptedStdin(["totally-bogus", "empty", "valid-app"]),
        stdout.stream,
        stderr.stream,
      );
      const result = await initApp({
        cwd: dir,
        interaction,
      });
      expect(result.appName).toBe("valid-app");
      expect(await Bun.file(join(dir, ".lando.yml")).exists()).toBe(true);
      expect(stderr.text()).toContain('no choice matches "totally-bogus"');
      expect(stderr.text()).toContain("Pick a recipe");
      expect(stderr.text()).toContain("Empty Landofile");
      expect(stdout.text()).toBe("");
    });
  });

  test("service-backed prompter: input that ends at the recipe picker names the recipe choice once", async () => {
    await withTempCwd(async (dir) => {
      const stderr = capturingWritable();
      const interaction = serviceBackedInteraction(
        scriptedStdin([]),
        capturingWritable().stream,
        stderr.stream,
      );

      const failure = await initApp({ cwd: dir, interaction }).then(
        () => undefined,
        (cause: unknown) => cause,
      );

      expect(failure).toBeInstanceOf(InteractionRequiredError);
      expect(failure).toMatchObject({
        message: "No recipe was chosen before input ended.",
        promptName: "recipe",
      });
      expect(String((failure as InteractionRequiredError).remediation)).toContain("--recipe <id>");
      expect(stderr.text().split("Pick a recipe").length - 1).toBe(1);
      expect(await Bun.file(join(dir, ".lando.yml")).exists()).toBe(false);
    });
  }, 5_000);

  test("fake prompter: explicit --recipe bypasses the recipe-selection prompt", async () => {
    await withTempCwd(async (dir) => {
      const { interaction, calls } = fakeInteraction({ name: "bypass-app" });
      const result = await initApp({
        cwd: dir,
        recipe: "empty",
        interaction,
      });
      expect(result.appName).toBe("bypass-app");
      const promptedNames = calls.flatMap((call) => call.specs.map((spec) => spec.name));
      expect(promptedNames).not.toContain("__recipe__");
    });
  });
});

describe("lando init — non-interactive recipe selection (US-031 AC2)", () => {
  test("subprocess: --no-interactive --recipe with --answer scaffolds without any prompt", async () => {
    await withTempCwd(async (dir) => {
      const result = await runCli(
        ["init", "--no-interactive", "--recipe=empty", "--answer=name=ci-app"],
        dir,
      );
      expect(result.exitCode).toBe(0);
      expect(result.stdout).not.toContain("Pick a recipe");
      expect(result.stderr).not.toContain("Pick a recipe");
      expect(result.stdout).toContain("Created ci-app at");
      expect(await Bun.file(join(dir, ".lando.yml")).exists()).toBe(true);
      expect(await Bun.file(join(dir, "server.js")).exists()).toBe(false);
    });
  });

  test("rejects the retired --full flag before writing", async () => {
    await withTempCwd(async (dir) => {
      const result = await runCli(["init", "--full", "--no-interactive", "--format=json"], dir);
      expect(result.exitCode).toBe(2);
      expect(JSON.parse(result.stdout)).toMatchObject({
        ok: false,
        error: { _tag: "UnknownCliFlagError", flag: "--full" },
      });
      expect(await Bun.file(join(dir, ".lando.yml")).exists()).toBe(false);
    });
  });

  test("subprocess: --no-interactive without --recipe defaults to empty", async () => {
    await withTempCwd(async (dir) => {
      const result = await runCli(["init", "--no-interactive", "--answer=name=default-ci"], dir);
      expect(result.exitCode).toBe(0);
      expect(result.stdout).not.toContain("Pick a recipe");
      expect(result.stderr).not.toContain("Pick a recipe");
      expect(result.stdout).toContain("Created default-ci at");
      expect(await Bun.file(join(dir, ".lando.yml")).text()).toContain("  id: empty\n");
      expect(await Bun.file(join(dir, "server.js")).exists()).toBe(false);
      expect(await Bun.file(join(dir, "package.json")).exists()).toBe(false);
    });
  });

  test("subprocess: --yes without --recipe accepts the default recipe", async () => {
    await withTempCwd(async (dir) => {
      const result = await runCli(["init", "--yes", "--answer=name=yes-app"], dir);
      expect(result.exitCode).toBe(0);
      expect(result.stdout).not.toContain("Pick a recipe");
      expect(result.stderr).not.toContain("Pick a recipe");
      expect(result.stdout).toContain("Created yes-app at");
      expect(await Bun.file(join(dir, ".lando.yml")).text()).toContain("  id: empty\n");
    });
  });
});
