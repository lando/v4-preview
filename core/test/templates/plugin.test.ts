import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { PLUGIN_SCAFFOLD_VARIANTS, planPluginScaffold } from "@lando/engine/operations/plugin-scaffold";
import { makeLandoPaths } from "@lando/paths";
import type { TemplateScopes } from "@lando/scaffold/template";
import { PathsService, StateStore } from "@lando/sdk/services";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { makeStateStore } from "@lando/state-store/service";
import { Effect, Exit } from "effect";
import { planPluginFiles, publishPluginFiles } from "../../src/cli/templates/plugin";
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
    expect(exit._tag, JSON.stringify(exit)).toBe("Success");
    expect(payloadReads).toBe(1);
    for (const output of planned.outputs) {
      expect(output.content).toEqual(new Uint8Array(await readFile(join(destination, output.path))));
    }
    expect(await Bun.file(join(destination, "node_modules/effect/package.json")).exists()).toBe(true);
    expect((await readdir(destination)).filter((entry) => entry.startsWith(".lando"))).toEqual([]);
  });
});

describe("bundled plugin files publication", () => {
  test.skipIf(process.platform === "win32")("preserves the compiler and shim executable modes", async () => {
    const native = "@typescript/typescript-linux-x64";
    const kit = createSourceKit({
      packages: [...createSourceKit().descriptor.packages, { name: native, version: "7.0.2" }],
      executables: [`nm/${native}/lib/tsc`],
    });
    const planned = await Effect.runPromise(plan(kit));
    expect((await runApply(publishPluginFiles(destination, planned)))._tag).toBe("Success");
    for (const path of [`node_modules/${native}/lib/tsc`, "node_modules/.bin/tsc"])
      expect((await lstat(join(destination, path))).mode & 0o777).toBe(0o755);
  });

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

  test("a disk that fills up while the kit is copied gives the error an ordinary template gives", async () => {
    await mkdir(destination);
    const planned = await Effect.runPromise(plan());
    const payload = await planned.source.plan.payload();
    if (payload.kind !== "files") throw new Error("Expected kit files.");
    const full = {
      ...planned,
      source: {
        ...planned.source,
        plan: {
          ...planned.source.plan,
          payload: async () => ({
            ...payload,
            files: payload.files.map((file) => ({
              path: file.path,
              get bytes(): Uint8Array {
                throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
              },
            })),
          }),
        },
      },
    };
    const exit = await runApply(publishPluginFiles(destination, full));
    const failure =
      exit._tag === "Failure" ? exit.cause.reasons.find((reason) => reason._tag === "Fail") : undefined;
    expect(failure?.error).toMatchObject({
      _tag: "FileIoError",
      operation: "persist",
      reason: "no-space",
      path: destination,
      message: `Failed to persist file at ${destination}: The filesystem has no free space.`,
    });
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
    expect(JSON.stringify(failure)).not.toContain(".lando-create-");
    expect(JSON.stringify(failure).match(/rerun/giu)).toHaveLength(1);
    expect(await readdir(destination)).toEqual([]);

    const retried = await Effect.runPromise(plan());
    expect((await runApply(publishPluginFiles(destination, retried)))._tag).toBe("Success");
    expect(await Bun.file(join(destination, "plugin.yaml")).exists()).toBe(true);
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

describe("a leftover node_modules tree", () => {
  test("is refused and kept", async () => {
    const planned = await Effect.runPromise(plan());
    await mkdir(join(destination, "node_modules"), { recursive: true });
    await writeFile(join(destination, "node_modules", "keep.txt"), "not Lando's");
    expect((await runApply(publishPluginFiles(destination, planned)))._tag).toBe("Failure");
    expect(await readFile(join(destination, "node_modules", "keep.txt"), "utf8")).toBe("not Lando's");
    expect(await readdir(destination)).toEqual(["node_modules"]);
  });
});
