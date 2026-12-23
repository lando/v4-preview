import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { PLUGIN_SCAFFOLD_VARIANTS, planPluginScaffold } from "@lando/engine/operations/plugin-scaffold";
import { managedStateDirForRoot } from "@lando/managed-file/publish";
import { makeLandoPaths } from "@lando/paths";
import type { TemplateScopes } from "@lando/scaffold/template";
import { PathsService, StateStore } from "@lando/sdk/services";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { makeStateStore } from "@lando/state-store/service";
import { Effect, Exit } from "effect";
import { checkOutputPath, templateBatches } from "../../src/cli/templates/files";
import {
  hasPendingPluginPublication,
  planPluginFiles,
  publishPluginFiles,
} from "../../src/cli/templates/plugin";
import { authoringManifestPins } from "../../src/plugins/authoring-kit/dependencies";
import { createSourceKit } from "../plugins/fixtures/authoring-kit-fixture";

let root: string;
let destination: string;

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "lando-plugin-template-")));
  destination = join(root, "plugin");
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const scopes = (answers: TemplateScopes["answers"] = {}): TemplateScopes => ({
  template: { id: "plugin", version: "0.1.0" },
  destination: { path: destination, name: basename(destination) },
  host: { os: process.platform, arch: process.arch },
  instance: basename(destination),
  mode: "new",
  project: {},
  values: {},
  answers: {
    package: "@acme/lando-plugin-staged",
    variant: "bare",
    cspace: "acme",
    description: "Staged plugin",
    ...answers,
  },
});

const ordinary = [
  {
    path: ".gitignore",
    content: new TextEncoder().encode("node_modules/\n"),
    action: "copy" as const,
  },
];

const plan = (kit = createSourceKit(), answers: TemplateScopes["answers"] = {}) =>
  planPluginFiles(scopes(answers), ordinary, kit.source);

const runApply = <A, E>(
  effect: Effect.Effect<A, E, PathsService | StateStore | PrivateFileAccessService>,
  signal?: AbortSignal,
) => {
  const paths = makeLandoPaths({ userDataRoot: join(root, "data") });
  return Effect.runPromiseExit(
    Effect.gen(function* () {
      const access = yield* PrivateFileAccessService;
      return yield* effect.pipe(
        Effect.provideService(PathsService, paths),
        Effect.provideService(StateStore, makeStateStore({ privateFileAccess: access, roots: paths.roots })),
      );
    }).pipe(Effect.provide(PrivateFileAccessService.layer)),
    { signal },
  );
};

describe("bundled plugin files plan", () => {
  test("reports all existing variants and freezes the same renderer bytes alongside ordinary files", async () => {
    let payloadReads = 0;
    const kit = createSourceKit({
      onPayload: () => {
        payloadReads += 1;
      },
    });
    for (const variant of PLUGIN_SCAFFOLD_VARIANTS) {
      const result = await Effect.runPromise(plan(kit, { variant }));
      const rendered = planPluginScaffold({
        name: "@acme/lando-plugin-staged",
        template: variant,
        cspace: "acme",
        description: "Staged plugin",
        authoring: authoringManifestPins(kit.descriptor),
      });
      expect(result.outputs.map(({ path }) => path)).toEqual([
        ".gitignore",
        ...Object.keys(rendered),
        `vendor/lando-sdk-${kit.sdkDigest}.tgz`,
      ]);
      for (const [path, content] of Object.entries(rendered)) {
        const output = result.outputs.find((file) => file.path === path);
        expect(output?.content).toEqual(new TextEncoder().encode(content));
      }
      expect(await readdir(root)).toEqual([]);
    }
    expect(payloadReads).toBe(PLUGIN_SCAFFOLD_VARIANTS.length);
  });

  test("does not create a destination when the authored files cannot be planned", async () => {
    const exit = await Effect.runPromiseExit(plan(createSourceKit(), { description: "\ud800" }));
    expect(exit._tag).toBe("Failure");
    expect(JSON.stringify(exit)).toContain("unpaired UTF-16 surrogate");
    expect(await readdir(root)).toEqual([]);
  });

  test("rejects a malformed SDK archive in the plan without touching disk", async () => {
    const kit = createSourceKit();
    const broken = {
      ...kit,
      source: {
        ...kit.source,
        plan: {
          ...kit.source.plan,
          payload: async () => ({
            kind: "files" as const,
            files: [
              {
                path: `vendor/lando-sdk-${kit.sdkDigest}.tgz`,
                bytes: new TextEncoder().encode("not an archive"),
              },
            ],
          }),
        },
      },
    };
    const exit = await Effect.runPromiseExit(plan(broken));
    expect(exit).toMatchObject({ _tag: "Failure" });
    expect(JSON.stringify(exit)).toContain("PluginAuthoringError");
    expect(await readdir(root)).toEqual([]);
  });

  test.each(["package.json", "node_modules/effect/extra"])(
    "checks combined inventory conflicts with %s before publication",
    async (path) => {
      const kit = createSourceKit();
      const exit = await Effect.runPromiseExit(
        planPluginFiles(scopes(), [{ path, content: new Uint8Array(), action: "copy" }], kit.source),
      );
      expect(exit._tag).toBe("Failure");
      expect(JSON.stringify(exit)).toContain("TemplateConflictError");
      expect(await readdir(root)).toEqual([]);
    },
  );

  test("prepares and publishes the exact planned bytes from one resolved payload", async () => {
    let payloadReads = 0;
    const kit = createSourceKit({
      onPayload: () => {
        payloadReads += 1;
      },
    });
    const planned = await Effect.runPromise(plan(kit));
    const exit = await runApply(publishPluginFiles(destination, planned));
    expect(exit).toMatchObject({ _tag: "Success", value: { recovered: false } });
    expect(payloadReads).toBe(1);
    for (const output of planned.outputs) {
      expect(output.content).toEqual(new Uint8Array(await readFile(join(destination, output.path))));
    }
    expect(await Bun.file(join(destination, "node_modules/effect/package.json")).exists()).toBe(true);
    expect(
      (await readdir(destination)).every((entry) => !entry.startsWith(".lando-plugin-scaffold.stage-")),
    ).toBe(true);
  });
});

describe("bundled plugin files publication", () => {
  test.skipIf(process.platform === "win32")(
    "preserves the compiler and shim executable modes in the managed batch",
    async () => {
      const native = "@typescript/typescript-linux-x64";
      const kit = createSourceKit({
        packages: [...createSourceKit().descriptor.packages, { name: native, version: "7.0.2" }],
        executables: [`nm/${native}/lib/tsc`],
      });
      const planned = await Effect.runPromise(plan(kit));
      expect((await runApply(publishPluginFiles(destination, planned)))._tag).toBe("Success");
      for (const path of [`node_modules/${native}/lib/tsc`, "node_modules/.bin/tsc"])
        expect((await lstat(join(destination, path))).mode & 0o777).toBe(0o755);
    },
  );

  test("removes the stage without publishing when kit preparation is interrupted", async () => {
    await mkdir(destination);
    const controller = new AbortController();
    const planned = await Effect.runPromise(plan());
    const interrupted = {
      ...planned,
      source: {
        ...planned.source,
        plan: {
          ...planned.source.plan,
          payload: async () => {
            controller.abort();
            return planned.source.plan.payload();
          },
        },
      },
    };

    const exit = await runApply(publishPluginFiles(destination, interrupted), controller.signal);
    expect(Exit.hasInterrupts(exit)).toBe(true);
    expect(await readdir(destination)).toEqual([]);
  });

  test("publishes nothing and stays retryable when kit preparation fails", async () => {
    await mkdir(destination);
    const broken = await Effect.runPromise(plan(createSourceKit({ omit: ["nm/typescript/package.json"] })));

    const exit = await runApply(publishPluginFiles(destination, broken));
    expect(exit._tag).toBe("Failure");
    const failure =
      exit._tag === "Failure" ? exit.cause.reasons.find((reason) => reason._tag === "Fail") : undefined;
    expect(failure?.error).toMatchObject({ pluginRoot: destination });
    expect(await readdir(destination)).toEqual([]);

    const retried = await Effect.runPromise(plan());
    expect((await runApply(publishPluginFiles(destination, retried)))._tag).toBe("Success");
    expect(await Bun.file(join(destination, "plugin.yaml")).exists()).toBe(true);
  });

  test("does not publish the kit when managed batch preparation fails and permits a retry", async () => {
    await mkdir(destination);
    const planned = await Effect.runPromise(plan());
    const state = managedStateDirForRoot(destination, join(root, "data"));
    const blocker = join(state, "staging");
    await mkdir(state, { recursive: true });
    await writeFile(blocker, "block batch preparation");
    const exit = await runApply(publishPluginFiles(destination, planned));
    expect(exit._tag).toBe("Failure");
    expect(JSON.stringify(exit)).toContain("ManagedFileTransactionError");
    expect(await readdir(destination)).toEqual([]);
    await rm(blocker);
    expect((await runApply(publishPluginFiles(destination, planned)))._tag).toBe("Success");
    expect(await Bun.file(join(destination, "node_modules/effect/package.json")).exists()).toBe(true);
  });

  test("does not create an absent destination when private preparation fails", async () => {
    const broken = await Effect.runPromise(plan(createSourceKit({ omit: ["nm/typescript/package.json"] })));
    const exit = await runApply(publishPluginFiles(destination, broken));
    expect(exit._tag).toBe("Failure");
    await expect(lstat(destination)).rejects.toMatchObject({ code: "ENOENT" });
  });

  test("preserves a file created while the scaffold is being prepared and refuses publication", async () => {
    await mkdir(destination);
    const planned = await Effect.runPromise(plan());
    const competing = {
      ...planned,
      source: {
        ...planned.source,
        plan: {
          ...planned.source.plan,
          payload: async () => {
            await writeFile(join(destination, "keep.txt"), "keep");
            return planned.source.plan.payload();
          },
        },
      },
    };
    const exit = await runApply(publishPluginFiles(destination, competing));
    expect(exit._tag).toBe("Failure");
    expect(JSON.stringify(exit)).toContain("TemplateConflictError");
    expect(await readFile(join(destination, "keep.txt"), "utf8")).toBe("keep");
    expect(await readdir(destination)).toEqual(["keep.txt"]);
  });

  test("refuses a replacement empty destination while preparing the kit", async () => {
    await mkdir(destination);
    const planned = await Effect.runPromise(plan());
    const competing = {
      ...planned,
      source: {
        ...planned.source,
        plan: {
          ...planned.source.plan,
          payload: async () => {
            await rename(destination, join(root, "moved"));
            await mkdir(destination);
            return planned.source.plan.payload();
          },
        },
      },
    };
    const exit = await runApply(publishPluginFiles(destination, competing));
    expect(exit._tag).toBe("Failure");
    expect(JSON.stringify(exit)).toContain("TemplateConflictError");
    expect(await readdir(destination)).toEqual([]);
    expect(await readdir(join(root, "moved"))).toEqual([]);
  });

  test("rechecks destination occupancy after planning", async () => {
    const planned = await Effect.runPromise(plan());
    await mkdir(destination);
    await writeFile(join(destination, "keep.txt"), "keep");
    const exit = await runApply(publishPluginFiles(destination, planned));
    expect(exit._tag).toBe("Failure");
    expect(JSON.stringify(exit)).toContain("TemplateConflictError");
    expect(await readFile(join(destination, "keep.txt"), "utf8")).toBe("keep");
    expect(await readdir(destination)).toEqual(["keep.txt"]);
  });
});

describe("interrupted plugin publication", () => {
  const journal = () =>
    runApply(
      Effect.gen(function* () {
        const batches = yield* templateBatches();
        return yield* batches.readJournal(destination);
      }),
    );
  const recoverPlan = (kit = createSourceKit(), answers: TemplateScopes["answers"] = {}) =>
    Effect.runPromise(planPluginFiles(scopes(answers), ordinary, kit.source, checkOutputPath));

  const interruptAfterFirstDependency = async () => {
    const planned = await Effect.runPromise(plan());
    // The existing batch checkpoint fires after the first ignored dependency is
    // published. The fixture leaves the same committing journal and on-disk
    // prefix as a hard kill, without executing plugin code or relying on timing.
    const stopped = await runApply(
      publishPluginFiles(destination, planned, (point, index) =>
        point === "after-mutation" && index === planned.outputs.length
          ? Effect.fail("inert process-stop checkpoint")
          : Effect.void,
      ),
    );
    expect(stopped._tag).toBe("Failure");
    expect(JSON.stringify(stopped)).toContain("checkpoint");
    const pending = await journal();
    expect(pending._tag).toBe("Success");
    if (pending._tag !== "Success" || pending.value?.state !== "committing")
      throw new Error("Expected a durable committing journal.");
    const first = pending.value.entries[planned.outputs.length];
    const last = pending.value.entries.at(-1);
    if (!first || !last || first.path === last.path) throw new Error("Expected a partial dependency suffix.");
    expect(await Bun.file(join(destination, first.path)).exists()).toBe(true);
    expect(await Bun.file(join(destination, last.path)).exists()).toBe(false);
    expect(await Bun.file(join(destination, "plugin.yaml")).exists()).toBe(true);
    const admission = await runApply(hasPendingPluginPublication(destination));
    expect(admission).toMatchObject({ _tag: "Success", value: true });
    return { planned, first, last, journal: pending.value };
  };

  test("recovers a child process that exits abruptly after publishing its first dependency", async () => {
    const child = Bun.spawn(
      [
        process.execPath,
        join(import.meta.dir, "fixtures/interrupted-plugin.ts"),
        root,
        JSON.stringify(scopes()),
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
    expect(code, stderr).toBe(73);
    const pending = await journal();
    expect(pending._tag).toBe("Success");
    if (pending._tag !== "Success" || pending.value?.state !== "committing")
      throw new Error("Expected a durable journal after abrupt process exit.");
    const last = pending.value.entries.at(-1);
    if (last === undefined) throw new Error("Expected an unfinished dependency.");
    expect(await Bun.file(join(destination, last.path)).exists()).toBe(false);
    const retried = await recoverPlan();
    expect((await runApply(publishPluginFiles(destination, retried)))._tag).toBe("Success");
    expect(await Bun.file(join(destination, last.path)).exists()).toBe(true);
    expect(await journal()).toMatchObject({ _tag: "Success", value: null });
  });

  test("resumes a partial ignored kit and leaves all authored bytes unchanged", async () => {
    const { planned, last } = await interruptAfterFirstDependency();
    const before = await readFile(join(destination, "package.json"));
    const retried = await recoverPlan();
    expect(retried.outputs).toEqual(planned.outputs);
    expect(await runApply(publishPluginFiles(destination, retried))).toMatchObject({
      _tag: "Success",
      value: { recovered: true },
    });
    expect(await readFile(join(destination, "package.json"))).toEqual(before);
    expect(await Bun.file(join(destination, last.path)).exists()).toBe(true);
    expect(await journal()).toMatchObject({ _tag: "Success", value: null });
    for (const output of planned.outputs)
      expect(await readFile(join(destination, output.path))).toEqual(Buffer.from(output.content));
  });

  test("restarts the exact publication after the interrupted destination is moved away", async () => {
    const { planned, first, last } = await interruptAfterFirstDependency();
    const moved = join(root, "moved-plugin");
    await rename(destination, moved);

    const retried = await recoverPlan();
    const result = await runApply(publishPluginFiles(destination, retried));
    expect(result, JSON.stringify(result)).toMatchObject({ _tag: "Success" });
    for (const output of planned.outputs)
      expect(await readFile(join(destination, output.path))).toEqual(Buffer.from(output.content));
    expect(await Bun.file(join(destination, last.path)).exists()).toBe(true);
    expect(await Bun.file(join(moved, first.path)).exists()).toBe(true);
    expect(await Bun.file(join(moved, last.path)).exists()).toBe(false);
    expect(await journal()).toMatchObject({ _tag: "Success", value: null });
  });

  test("preserves a moved publication when the new plan does not match", async () => {
    const { journal: pending, first, last } = await interruptAfterFirstDependency();
    const moved = join(root, "moved-plugin");
    await rename(destination, moved);

    const changed = await recoverPlan(createSourceKit(), { description: "Different answers" });
    const refused = await runApply(publishPluginFiles(destination, changed));
    expect(JSON.stringify(refused)).toContain("Retry with the same answers and authoring kit");
    expect(await lstat(destination).catch(() => null)).toBeNull();
    if (last.stageFile === undefined) throw new Error("Expected a pending stage file.");
    expect(await Bun.file(join(pending.stagingDir, last.stageFile)).exists()).toBe(true);
    expect(await Bun.file(join(moved, first.path)).exists()).toBe(true);
    expect((await runApply(publishPluginFiles(destination, await recoverPlan())))._tag).toBe("Success");
  });

  test("restarts after an interruption leaves an empty destination and no private stage", async () => {
    const { journal: pending, first, last } = await interruptAfterFirstDependency();
    const moved = join(root, "moved-plugin");
    await rename(destination, moved);
    await mkdir(destination);
    // The stage is already gone but its committing record has not been cleared.
    await rename(pending.stagingDir, join(root, "retired-stage"));

    const retried = await recoverPlan();
    const result = await runApply(publishPluginFiles(destination, retried));
    expect(result, JSON.stringify(result)).toMatchObject({ _tag: "Success" });
    expect(await Bun.file(join(destination, last.path)).exists()).toBe(true);
    expect(await Bun.file(join(moved, first.path)).exists()).toBe(true);
    expect(await journal()).toMatchObject({ _tag: "Success", value: null });
  });

  test("refuses unknown files within the partial kit, then retries after the user moves them", async () => {
    const interrupted = await interruptAfterFirstDependency();
    const competing = join(destination, "node_modules", "keep.txt");
    await writeFile(competing, "user file");
    const retried = await recoverPlan();
    const exit = await runApply(publishPluginFiles(destination, retried));
    expect(exit._tag).toBe("Failure");
    expect(JSON.stringify(exit)).toContain("TemplateConflictError");
    expect(await readFile(competing, "utf8")).toBe("user file");
    expect(await Bun.file(join(destination, interrupted.last.path)).exists()).toBe(false);
    expect(await journal()).toMatchObject({ _tag: "Success", value: interrupted.journal });
    await rm(competing); // The fixture owns this file; simulate the user moving it aside.
    expect((await runApply(publishPluginFiles(destination, retried)))._tag).toBe("Success");
  });

  test("refuses a modified published dependency and preserves its contents and journal", async () => {
    const interrupted = await interruptAfterFirstDependency();
    const competing = join(destination, interrupted.first.path);
    await writeFile(competing, "user edit");
    const exit = await runApply(publishPluginFiles(destination, await recoverPlan()));
    expect(exit._tag).toBe("Failure");
    expect(JSON.stringify(exit)).toContain("conflict");
    expect(await readFile(competing, "utf8")).toBe("user edit");
    expect(await Bun.file(join(destination, interrupted.last.path)).exists()).toBe(false);
    expect(await journal()).toMatchObject({ _tag: "Success", value: interrupted.journal });
  });

  test("refuses an independently created pending file even when its bytes match the staged inode", async () => {
    const interrupted = await interruptAfterFirstDependency();
    const staged = interrupted.last.stageFile;
    if (staged === undefined) throw new Error("Expected a pending stage file.");
    const bytes = await readFile(join(interrupted.journal.stagingDir, staged));
    const competing = join(destination, interrupted.last.path);
    await writeFile(competing, bytes, { flag: "wx" });
    const exit = await runApply(publishPluginFiles(destination, await recoverPlan()));
    expect(exit._tag).toBe("Failure");
    expect(JSON.stringify(exit)).toContain("TemplateConflictError");
    expect(await readFile(competing)).toEqual(bytes);
    expect(await journal()).toMatchObject({ _tag: "Success", value: interrupted.journal });
  });

  test("refuses changed answers for an interrupted publication", async () => {
    const interrupted = await interruptAfterFirstDependency();
    const changed = await recoverPlan(createSourceKit(), { description: "Different" });
    expect((await runApply(publishPluginFiles(destination, changed)))._tag).toBe("Failure");
    expect(await journal()).toMatchObject({ _tag: "Success", value: interrupted.journal });
    expect(await Bun.file(join(destination, interrupted.last.path)).exists()).toBe(false);
  });

  test("does not adopt an unjournaled node_modules tree", async () => {
    const planned = await Effect.runPromise(plan());
    await mkdir(join(destination, "node_modules"), { recursive: true });
    await writeFile(join(destination, "node_modules", "keep.txt"), "not Lando's");
    expect(await runApply(hasPendingPluginPublication(destination))).toMatchObject({
      _tag: "Success",
      value: false,
    });
    expect((await runApply(publishPluginFiles(destination, planned)))._tag).toBe("Failure");
    expect(await readFile(join(destination, "node_modules", "keep.txt"), "utf8")).toBe("not Lando's");
    expect(await readdir(destination)).toEqual(["node_modules"]);
  });
});
