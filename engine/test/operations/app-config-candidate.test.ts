import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmod, lstat, mkdir, mkdtemp, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LandofileRuntimeInputs } from "@lando/landofile/ports";
import { makeSnapshotBoundary } from "@lando/managed-file/snapshot-boundary";
import { makeLandoPaths } from "@lando/paths";
import { EventService, PathsService, StateStore } from "@lando/sdk/services";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { makeStateStore } from "@lando/state-store/service";
import { Effect } from "effect";
import { installEngineComposition } from "../../src/composition.ts";
import { appConfigEdit, appConfigSet, appConfigUnset } from "../../src/operations/app-config-write.ts";
import { withAppMutationLock } from "../../src/operations/app-mutation-lock.ts";
import { appRemoteAdd, appRemoteRemove } from "../../src/operations/remote.ts";
import * as PluginRegistryLayer from "../../src/plugins/registry.ts";
import { captureCommandWarnings } from "../../src/services/command-warnings.ts";
import * as Events from "../../src/services/event-service.ts";
import { loadLandofileLayers } from "../../src/services/landofile-live.ts";
import { ownerOnlyFileAccess } from "../private-file-access.ts";
import { beforeBatch, interruptManagedFileBatch } from "../services/interrupted-managed-file-batch.ts";

const previous = globalThis.__landoEngineCompositionInputs;
let root = "";
let app = "";
const original = "name: original\n";
const remote = "includes:\n  - source: github:acme/shared\n    path: fragment.yml\n";
let clones = 0;
let beforeReadable: (() => Effect.Effect<void>) | undefined;
let store = makeStateStore({
  privateFileAccess: { enforce: async () => undefined, verify: async () => undefined },
});

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "lando-app-config-candidate-"));
  app = join(root, "app");
  await mkdir(app);
  await writeFile(join(app, ".lando.yml"), original);
  clones = 0;
  beforeReadable = undefined;
  const cacheRoot = join(root, "cache");
  store = makeStateStore({
    privateFileAccess: { enforce: async () => undefined, verify: async () => undefined },
    roots: {
      userConfRoot: cacheRoot,
      userCacheRoot: cacheRoot,
      userDataRoot: cacheRoot,
      systemPluginRoot: cacheRoot,
    },
  });
  const boundary = makeSnapshotBoundary({
    journalRoot: () => join(root, "state"),
    privateFileAccess: ownerOnlyFileAccess,
  });
  const inputs: LandofileRuntimeInputs = {
    templates: { modules: [] },
    stateStore: store,
    snapshotBoundary: {
      ...boundary,
      assertReadable: (appRoot) =>
        Effect.suspend(() => beforeReadable?.() ?? Effect.void).pipe(
          Effect.andThen(boundary.assertReadable(appRoot)),
        ),
    },
    ports: {
      resolveUserCacheRoot: () => join(root, "cache"),
      resolveUserIncludesDir: () => join(root, "includes"),
      sources: {
        git: {
          fetch: async ({ dest }) => {
            clones++;
            await mkdir(dest, { recursive: true });
            await writeFile(join(dest, "fragment.yml"), "services:\n  web:\n    image: alpine\n");
            return { commit: "a".repeat(40) };
          },
        },
      },
    },
  };
  installEngineComposition({
    bundledPluginModules: [],
    builtInCommands: { ids: [], aliases: [], topics: [] },
    builtInEventCommands: { refused: new Map(), asks: new Set() },
    recordedCommandInputs: async () => new Map(),
    landofileRuntimeInputs: inputs,
    landofileSourcePorts: () => ({ sources: inputs.ports.sources }),
    hostProxyWorkerEntry: () => ({
      execPath: process.execPath,
      entryPath: undefined,
      bunSourceEntryPath: "unused",
    }),
    locateContainerHelper: () => Effect.die("Unused container helper"),
    resolveContainerHelper: () => Effect.die("Unused container helper"),
  });
});
afterEach(async () => {
  globalThis.__landoEngineCompositionInputs = previous;
  await rm(root, { recursive: true, force: true });
});

type ConfigTestServices = StateStore | PathsService | PrivateFileAccessService;
const run = <A, E>(effect: Effect.Effect<A, E, ConfigTestServices>) =>
  Effect.runPromise(
    effect.pipe(
      Effect.provideService(StateStore, store),
      Effect.provideService(PathsService, makeLandoPaths({ userDataRoot: join(root, "state") })),
      Effect.provide(PrivateFileAccessService.layer),
    ),
  );

test("a config write nested in a held app lock reuses that lock", async () => {
  const set = await run(
    withAppMutationLock(
      { id: "fixture", root: app, kind: "user" },
      appConfigSet({ cwd: app, key: "x-nested", value: "written" }),
    ),
  );
  expect(set.changed).toBe(true);
  expect(await Bun.file(join(app, ".lando.yml")).text()).toBe(`${original}x-nested: written\n`);
});

const variant = (when: boolean) => `  - when: ${when}
    config:
      services:
        edge:
          image: nginx
          environment:
            MODE: variant
`;

const editMode = () =>
  run(
    captureCommandWarnings(
      appConfigSet({ cwd: app, key: "services.edge.environment.MODE", value: "edited" }),
    ).pipe(Effect.provide(Events.layerRuntime)),
  );

const unsetMode = () =>
  run(
    captureCommandWarnings(appConfigUnset({ cwd: app, key: "services.edge.environment.MODE" })).pipe(
      Effect.provide(Events.layerRuntime),
    ),
  );

test.each([true, false])("set then unset restores the sole variant's bytes with when: %s", async (when) => {
  const file = join(app, ".lando.yml");
  const text = `${original}variants:\n  - when: ${when}\n    config:\n      services:\n        edge:\n          image: alpine # keep\n`;
  await writeFile(file, text);
  expect((await editMode()).value).not.toHaveProperty("effective");
  const { value, warnings } = await unsetMode();
  const selector = "variants[0].config.services.edge.environment.MODE";
  expect(value).toMatchObject({ changed: true, key: selector });
  expect(value).not.toHaveProperty("effective");
  expect(warnings).toMatchObject([{ code: "LANDO_CONFIG_VARIANT_TARGET", context: { selector } }]);
  expect(await Bun.file(file).text()).toBe(text);
});

test.each([true, false])(
  "unset warns about a settings-only variant with top-level key present: %s",
  async (present) => {
    const file = join(app, ".lando.yml");
    const top = present ? "services:\n  edge:\n    image: alpine\n    environment:\n      MODE: old\n" : "";
    const text = `${original}${top}variants:\n${variant(false).replace("          image: nginx\n", "")}`;
    await writeFile(file, text);
    const { value, warnings } = await unsetMode();
    expect(value).toMatchObject({ changed: present, key: "services.edge.environment.MODE" });
    expect(warnings).toMatchObject([
      {
        code: "LANDO_CONFIG_VARIANT_OVERRIDE",
        context: { selector: "variants[0].config.services.edge.environment.MODE" },
      },
    ]);
    if (!present) expect(await Bun.file(file).text()).toBe(text);
  },
);

test.each([true, false])("set follows the sole variant service even with when: %s", async (when) => {
  const file = join(app, ".lando.yml");
  await writeFile(file, `${original}variants:\n${variant(when)}`);
  const { value, warnings } = await editMode();
  const selector = "variants[0].config.services.edge.environment.MODE";
  expect(value.affectedPaths).toEqual([selector]);
  expect(warnings).toMatchObject([{ code: "LANDO_CONFIG_VARIANT_TARGET", context: { selector } }]);
  expect(Bun.YAML.parse(await Bun.file(file).text())).toEqual({
    name: "original",
    variants: [{ when, config: { services: { edge: { image: "nginx", environment: { MODE: "edited" } } } } }],
  });
});

test.each([".lando.base.yml", ".lando.local.yml", "fragment.yml"])(
  "a definition in %s keeps the canonical edit outside a variant",
  async (owner) => {
    const file = join(app, ".lando.yml");
    const include = owner === "fragment.yml" ? "includes: [fragment.yml]\n" : "";
    await writeFile(join(app, owner), "services:\n  edge:\n    image: alpine\n");
    await writeFile(file, `${original}${include}variants:\n${variant(false)}`);
    const { value, warnings } = await editMode();
    expect(value.key).toBe("services.edge.environment.MODE");
    expect(warnings).toMatchObject([
      {
        code: "LANDO_CONFIG_VARIANT_OVERRIDE",
        context: { selector: "variants[0].config.services.edge.environment.MODE" },
      },
    ]);
    expect(Bun.YAML.parse(await Bun.file(file).text())).toHaveProperty(value.key, "edited");
  },
);

const settingsOnly = variant(false).replace("          image: nginx\n", "");
test.each(["", "brokenKey: true\n"])(
  "settings alone never capture an edit, including on an invalid app: %j",
  async (extra) => {
    await writeFile(join(app, ".lando.yml"), `${original}${extra}variants:\n${settingsOnly}`);
    expect((await editMode()).value.key).toBe("services.edge.environment.MODE");
  },
);

test("a build defines the service, but a second settings-only variant can shadow the edit", async () => {
  await writeFile(
    join(app, ".lando.yml"),
    `${original}variants:\n${variant(false).replace("image: nginx", "build: .")}${settingsOnly}`,
  );
  const { value, warnings } = await editMode();
  expect(value.key).toBe("variants[0].config.services.edge.environment.MODE");
  expect(warnings).toMatchObject([
    { code: "LANDO_CONFIG_VARIANT_TARGET" },
    {
      code: "LANDO_CONFIG_VARIANT_OVERRIDE",
      context: { selector: "variants[1].config.services.edge.environment.MODE" },
    },
  ]);
});

test.each([
  [
    "services:\n        web: !override\n          image: nginx\n          environment:\n            MODE: variant",
    true,
  ],
  ["services: !override\n        other:\n          image: nginx", true],
  ["services:\n        web: !override\n          image: nginx", true],
  ["services:\n        web: !reset", true],
  ["services:\n        web:\n          image: nginx", false],
] as const)("set detects a shadowing variant for %s", async (overlay, shadows) => {
  const key = "services.web.environment.MODE";
  await writeFile(
    join(app, ".lando.yml"),
    `${original}services:\n  web:\n    image: alpine\nvariants:\n  - config:\n      ${overlay}\n`,
  );
  const { warnings } = await run(
    captureCommandWarnings(appConfigSet({ cwd: app, key, value: "edited" })).pipe(
      Effect.provide(Events.layerRuntime),
    ),
  );
  expect(warnings).toMatchObject(
    shadows
      ? [
          {
            code: "LANDO_CONFIG_VARIANT_OVERRIDE",
            context: { path: key, selector: `variants[0].config.${key}` },
          },
        ]
      : [],
  );
});

test("set refuses multiple variant owners; indexed set and unset edit only that owner", async () => {
  const file = join(app, ".lando.yml");
  const text = `${original}variants:\n${variant(true)}${variant(false)}`;
  await writeFile(file, text);
  const first = "variants[0].config.services.edge.environment.MODE";
  const second = "variants[1].config.services.edge.environment.MODE";
  await expect(editMode()).rejects.toMatchObject({
    _tag: "LandofileWriteValidationError",
    issues: [
      expect.objectContaining({ displayPath: first }),
      expect.objectContaining({ displayPath: second }),
    ],
  });
  await expect(unsetMode()).rejects.toMatchObject({
    _tag: "LandofileWriteValidationError",
    issues: [
      expect.objectContaining({ displayPath: first }),
      expect.objectContaining({ displayPath: second }),
    ],
  });
  expect(await Bun.file(file).text()).toBe(text);
  expect((await run(appConfigSet({ cwd: app, key: second, value: "explicit" }))).affectedPaths).toEqual([
    second,
  ]);
  expect((await run(appConfigUnset({ cwd: app, key: first }))).changed).toBe(true);
  const result = Bun.YAML.parse(await Bun.file(file).text());
  expect(result).not.toHaveProperty(first);
  expect(result).toHaveProperty(second, "explicit");
});

test.each(["", "    environment:\n      MODE: old\n"])(
  "a root service keeps its edit with a shadow warning %j",
  async (existing) => {
    const file = join(app, ".lando.yml");
    await writeFile(
      file,
      `${original}services:\n  edge:\n    image: alpine\n${existing}variants:\n${variant(false)}`,
    );
    const { warnings } = await editMode();
    expect(warnings).toMatchObject([
      {
        code: "LANDO_CONFIG_VARIANT_OVERRIDE",
        context: { selector: "variants[0].config.services.edge.environment.MODE" },
      },
    ]);
    const result = Bun.YAML.parse(await Bun.file(file).text());
    expect(result).toHaveProperty("services.edge.environment.MODE", "edited");
    expect(result).toHaveProperty("variants[0].config.services.edge.environment.MODE", "variant");
  },
);

test.each(["live", "dangling"] as const)(
  "set, unset, and edit refuse a %s symlinked .lando.yml without opening the editor",
  async (kind) => {
    const file = join(app, ".lando.yml");
    const target = join(app, "shared.yml");
    await rm(file);
    await writeFile(join(app, ".lando.dist.yml"), original);
    if (kind === "live") await writeFile(target, original);
    await symlink(target, file);
    const outcomes = await run(
      Effect.all([
        Effect.result(appConfigSet({ cwd: app, key: "x-ordinary", value: "after" })),
        Effect.result(appConfigUnset({ cwd: app, key: "name" })),
        Effect.result(
          appConfigEdit({
            cwd: app,
            editorRunner: async () => {
              throw new Error("The editor must not open on a symlinked Landofile.");
            },
          }),
        ),
      ]),
    );
    expect(outcomes).toHaveLength(3);
    for (const outcome of outcomes)
      expect(outcome).toMatchObject({
        _tag: "Failure",
        failure: {
          _tag: "NotImplementedError",
          message: `Lando does not write through the symbolic link at ${file}.`,
        },
      });
    expect((await lstat(file)).isSymbolicLink()).toBe(true);
    if (kind === "live") expect(await Bun.file(target).text()).toBe(original);
  },
);

const recoveryDir = () => join(root, "state", "config-recovery");
const recoveredBuffers = async () => {
  const names = await readdir(recoveryDir()).catch(() => []);
  return Promise.all(
    names.map(async (name) => ({
      name,
      mode: (await lstat(join(recoveryDir(), name))).mode & 0o777,
      content: await Bun.file(join(recoveryDir(), name)).text(),
    })),
  );
};

test.each(["set", "unset"] as const)(
  "edit merges a buffer with a separate change made by app config %s",
  async (verb) => {
    const file = join(app, ".lando.yml");
    const before = `${original}x-ordinary: before\n`;
    await writeFile(file, before);
    const outcome = await run(
      appConfigEdit({
        cwd: app,
        editorRunner: async ({ content }) => {
          expect(content).toBe(before);
          const change =
            verb === "set"
              ? await run(appConfigSet({ cwd: app, key: "x-ordinary", value: "after" }))
              : await run(appConfigUnset({ cwd: app, key: "x-ordinary" }));
          expect(change.changed).toBe(true);
          return { kind: "edited", content: `x-editor: yes\n${content}` };
        },
      }),
    );
    expect(outcome).toMatchObject({ subcommand: "edit", changed: true, merged: true, dryRun: false });
    expect(await Bun.file(file).text()).toBe(
      `x-editor: yes\n${verb === "set" ? before.replace("before", "after") : original}`,
    );
    expect(await recoveredBuffers()).toEqual([]);
  },
);

test.each([
  ["an untouched buffer", (content: string) => content],
  ["a buffer repeating the other change", (content: string) => content.replace("before", "after")],
] as const)("edit doesn't report a merge for %s", async (_label, edit) => {
  const file = join(app, ".lando.yml");
  const before = `${original}x-ordinary: before\n`;
  await writeFile(file, before);
  const outcome = await run(
    appConfigEdit({
      cwd: app,
      editorRunner: async ({ content }) => {
        await run(appConfigSet({ cwd: app, key: "x-ordinary", value: "after" }));
        return { kind: "edited", content: edit(content) };
      },
    }),
  );
  expect(outcome).toMatchObject({ subcommand: "edit", changed: false, merged: false });
  expect(await Bun.file(file).text()).toBe(before.replace("before", "after"));
  expect(await recoveredBuffers()).toEqual([]);
});

test("edit keeps the buffer when a clean line merge produces an invalid Landofile", async () => {
  const file = join(app, ".lando.yml");
  const external = `${original}x-dup: theirs\n`;
  const buffer = `x-dup: mine\n${original}`;
  const outcome = await run(
    appConfigEdit({
      cwd: app,
      editorRunner: async () => {
        await writeFile(file, external);
        return { kind: "edited", content: buffer };
      },
    }).pipe(Effect.result),
  );
  const kept = await recoveredBuffers();
  expect(kept).toEqual([{ name: expect.stringMatching(/-lando\.yml$/u), mode: 0o600, content: buffer }]);
  expect(outcome).toMatchObject({
    _tag: "Failure",
    failure: {
      _tag: "ConfigWriteConflictError",
      recoveryFile: join(recoveryDir(), kept[0]?.name ?? ""),
      message: expect.stringContaining("combine into an invalid file"),
      issues: [
        expect.objectContaining({ message: expect.stringContaining('Duplicate mapping key "x-dup"') }),
      ],
    },
  });
  expect(await Bun.file(file).text()).toBe(external);
});

// A read-only directory blocks the write only for a non-root POSIX user.
test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "a merged edit that can't be written fails with the write error",
  async () => {
    const file = join(app, ".lando.yml");
    const external = `${original}x-external: theirs\n`;
    try {
      const outcome = await run(
        appConfigEdit({
          cwd: app,
          editorRunner: async ({ content }) => {
            await writeFile(file, external);
            await chmod(app, 0o555);
            return { kind: "edited", content: `x-buffer: mine\n${content}` };
          },
        }).pipe(Effect.result),
      );
      expect(outcome).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "ConfigError", message: `Failed to write ${file}` },
      });
    } finally {
      await chmod(app, 0o755);
    }
    expect(await recoveredBuffers()).toEqual([]);
    expect(await Bun.file(file).text()).toBe(external);
  },
);

test("edit keeps an overlapping buffer in a recovery file and leaves the other change", async () => {
  const file = join(app, ".lando.yml");
  const before = `${original}x-ordinary: before\n`;
  const buffer = `${original}x-ordinary: mine\n`;
  await writeFile(file, before);
  const outcome = await run(
    appConfigEdit({
      cwd: app,
      editorRunner: async () => {
        await run(appConfigSet({ cwd: app, key: "x-ordinary", value: "after" }));
        return { kind: "edited", content: buffer };
      },
    }).pipe(Effect.result),
  );
  const kept = await recoveredBuffers();
  expect(kept).toEqual([{ name: expect.stringMatching(/-lando\.yml$/u), mode: 0o600, content: buffer }]);
  const recoveryFile = join(recoveryDir(), kept[0]?.name ?? "");
  expect(outcome).toMatchObject({
    _tag: "Failure",
    failure: {
      _tag: "ConfigWriteConflictError",
      file,
      recoveryFile,
      message:
        "Your edits overlap changes made to the app Landofile while the editor was open, so nothing was saved.",
      remediation: `Your edits are saved at ${recoveryFile}. Run \`lando app:config edit\` again and apply them to the current file.`,
    },
  });
  expect(await Bun.file(file).text()).toBe(before.replace("before", "after"));
});

test("a dry-run edit reports a merge with a concurrent change and writes nothing", async () => {
  const file = join(app, ".lando.yml");
  const before = `${original}x-ordinary: before\n`;
  await writeFile(file, before);
  const outcome = await run(
    appConfigEdit({
      cwd: app,
      dryRun: true,
      editorRunner: async ({ content }) => {
        await run(appConfigSet({ cwd: app, key: "x-ordinary", value: "after" }));
        return { kind: "edited", content: `x-editor: yes\n${content}` };
      },
    }),
  );
  expect(outcome).toMatchObject({ subcommand: "edit", changed: true, merged: true, dryRun: true });
  expect(await Bun.file(file).text()).toBe(before.replace("before", "after"));
  expect(await recoveredBuffers()).toEqual([]);
});

const externalSaves = (file: string, contents: (check: number) => string | undefined) => {
  let checks = 0;
  beforeReadable = () =>
    Effect.promise(async () => {
      const content = contents(++checks);
      if (content !== undefined) await writeFile(file, content);
    });
};

test("remote add and remove preserve the original Landofile bytes and string settings", async () => {
  const file = join(app, ".lando.yml");
  const text = "# team notes\nname: demo\nservices:\n  web: # my server\n    type: nginx\n";
  await writeFile(file, text);
  const target = { cwd: app, name: "prod.us" };
  const config = { source: "ssh", host: "example.com", port: "22", enabled: "true" };
  await run(appRemoteAdd({ ...target, config }));
  expect((await run(loadLandofileLayers(app, file))).document.remotes).toEqual({ "prod.us": config });
  await run(appRemoteRemove(target));
  expect(await Bun.file(file).text()).toBe(text);
});

test.each([".lando.dist.yml", "fragment.yml", ".lando.local.yml"])(
  "remote edits identify the owner in %s without shadowing it",
  async (owner) => {
    const file = join(app, ".lando.yml");
    const text = original + (owner === "fragment.yml" ? "includes: [fragment.yml]\n" : "");
    await writeFile(file, text);
    await writeFile(join(app, owner), "remotes:\n  prod:\n    source: ssh\n");
    const target = { cwd: app, name: "prod" };
    for (const operation of [
      appRemoteAdd({ ...target, config: { source: "test" } }),
      appRemoteRemove(target),
    ]) {
      await expect(run(operation)).rejects.toMatchObject({
        _tag: "RemoteError",
        remediation: expect.stringContaining(owner),
      });
    }
    expect(await Bun.file(file).text()).toBe(text);
  },
);

test("remote removal retries against an editor save rather than dropping the new sibling", async () => {
  const file = join(app, ".lando.yml");
  const before = `${original}remotes:\n  prod:\n    source: ssh\n`;
  await writeFile(file, before);
  const added = "  stage: # keep\n    source: test\n";
  externalSaves(file, (check) => (check === 2 ? before + added : undefined));
  await run(appRemoteRemove({ cwd: app, name: "prod" }));
  expect(await Bun.file(file).text()).toBe(`${original}remotes:\n${added}`);
});

test("edit merges again with an external save observed during candidate validation", async () => {
  const file = join(app, ".lando.yml");
  const external = `${original}x-external: preserved\n`;
  // The third readiness check runs inside candidate validation, after the save's own comparison.
  externalSaves(file, (check) => (check === 3 ? external : undefined));
  const outcome = await run(
    appConfigEdit({
      cwd: app,
      editorRunner: async ({ content }) => ({ kind: "edited", content: `x-editor: yes\n${content}` }),
    }),
  );
  expect(outcome).toMatchObject({ changed: true, merged: true });
  expect(await Bun.file(file).text()).toBe(`x-editor: yes\n${external}`);
});

test("edit stops merging after three attempts when the file keeps changing", async () => {
  const file = join(app, ".lando.yml");
  const buffer = `x-editor: yes\n${original}`;
  externalSaves(file, (check) => (check >= 3 ? `${original}x-external: "${check}"\n` : undefined));
  const outcome = await run(
    appConfigEdit({ cwd: app, editorRunner: async () => ({ kind: "edited", content: buffer }) }).pipe(
      Effect.result,
    ),
  );
  expect(outcome).toMatchObject({
    _tag: "Failure",
    failure: {
      _tag: "ConfigWriteConflictError",
      message: "The app Landofile kept changing while your edits were saved, so nothing was saved.",
    },
  });
  expect(await recoveredBuffers()).toMatchObject([{ content: buffer }]);
  expect(await Bun.file(file).text()).toMatch(/^name: original\nx-external: "\d+"\n$/u);
});

test.each(["set", "unset", "create"] as const)(
  "app config %s re-applies its change over an external save made during validation",
  async (verb) => {
    const file = join(app, ".lando.yml");
    const before = `${original}x-ordinary: before\n`;
    const external = `${before}x-external: preserved\n`;
    if (verb === "create") {
      await rm(file);
      await writeFile(join(app, ".lando.dist.yml"), original);
    } else {
      await writeFile(file, before);
    }
    externalSaves(file, (check) => (check === 2 ? external : undefined));
    const mutation = Effect.gen(function* () {
      if (verb === "unset") {
        return yield* appConfigUnset({ cwd: app, key: "x-ordinary" });
      }
      return yield* appConfigSet({ cwd: app, key: "x-ordinary", value: "after", type: "string" });
    });
    const outcome = await run(mutation);
    expect(outcome.changed).toBe(true);
    expect(await Bun.file(file).text()).toBe(
      verb === "unset"
        ? `${original}x-external: preserved\n`
        : `${original}x-ordinary: after\nx-external: preserved\n`,
    );
    expect((await readdir(app)).some((name) => name.startsWith(".lando.yml.tmp-"))).toBe(false);
  },
);

test("app config set preserves a symlink to identical bytes installed before publication", async () => {
  const file = join(app, ".lando.yml");
  const target = join(app, "shared.yml");
  await writeFile(target, original);
  let checks = 0;
  beforeReadable = () =>
    Effect.promise(async () => {
      if (++checks !== 3) return;
      await rm(file);
      await symlink(target, file);
    });

  const outcome = await run(
    appConfigSet({ cwd: app, key: "x-ordinary", value: "after" }).pipe(Effect.result),
  );

  expect(outcome).toMatchObject({ _tag: "Failure", failure: { _tag: "NotImplementedError" } });
  expect((await lstat(file)).isSymbolicLink()).toBe(true);
  expect(await Bun.file(target).text()).toBe(original);
});

test("a retried set reports the layer from the accepted candidate", async () => {
  const file = join(app, ".lando.yml");
  await writeFile(join(app, ".lando.local.yml"), "name: local\n");
  const user = join(app, ".lando.user.yml");
  let checks = 0;
  beforeReadable = () =>
    Effect.promise(async () => {
      if (++checks !== 3) return;
      await writeFile(file, `${original}x-external: retained\n`);
      await writeFile(user, "name: mine\n");
    });
  const result = await run(appConfigSet({ cwd: app, key: "name", value: "edited" }));
  expect(result.effective).toEqual({ kind: "shadowed", layer: "user", file: await realpath(user) });
  expect(await Bun.file(file).text()).toBe("name: edited\nx-external: retained\n");
});

test("app config set gives up when the file keeps changing during validation", async () => {
  const file = join(app, ".lando.yml");
  let checks = 0;
  externalSaves(file, (check) => {
    checks = check;
    return check >= 2 ? `${original}x-external: ${check}\n` : undefined;
  });
  const outcome = await run(
    appConfigSet({ cwd: app, key: "x-ordinary", value: "after" }).pipe(Effect.result),
  );
  expect(outcome).toMatchObject({
    _tag: "Failure",
    failure: {
      _tag: "ConfigWriteConflictError",
      message: "The app Landofile kept changing while Lando was editing it.",
      remediation: `Retry once nothing else is writing ${file}.`,
    },
  });
  expect(await Bun.file(file).text()).toBe(`${original}x-external: ${checks}\n`);
});

test("parallel config writes under one inherited lock each land on the other's result", async () => {
  const readyToRead = Promise.withResolvers<void>();
  const readyToValidate = Promise.withResolvers<void>();
  let checks = 0;
  beforeReadable = () =>
    Effect.promise(async () => {
      const check = ++checks;
      if (check === 2) readyToRead.resolve();
      if (check === 4) readyToValidate.resolve();
      await (check <= 2 ? readyToRead.promise : readyToValidate.promise);
    });
  const results = await run(
    withAppMutationLock(
      { id: "fixture", root: app, kind: "user" },
      Effect.forEach(
        ["x-first", "x-second"],
        (key) => Effect.result(appConfigSet({ cwd: app, key, value: "written", type: "string" })),
        { concurrency: "unbounded" },
      ),
    ),
  );
  expect(results.map((result) => result._tag)).toEqual(["Success", "Success"]);
  const written = await Bun.file(join(app, ".lando.yml")).text();
  expect(written).toContain("x-first: written\n");
  expect(written).toContain("x-second: written\n");
  expect(await readdir(app)).toEqual([".lando.yml"]);
});

test.each(["set", "unset"] as const)(
  "app config %s reads the source after acquiring the app lock",
  async (verb) => {
    const file = join(app, ".lando.yml");
    const held = Promise.withResolvers<void>();
    const waiting = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const afterHolder = `${original}x-holder: preserved\nx-ordinary: before\n`;
    const owner = run(
      withAppMutationLock(
        { id: "fixture", root: app, kind: "user" },
        Effect.promise(async () => {
          held.resolve();
          await release.promise;
          await writeFile(file, afterHolder);
        }),
      ),
    );
    const writer = Effect.gen(function* () {
      return verb === "set"
        ? yield* appConfigSet({ cwd: app, key: "x-ordinary", value: "after" })
        : yield* appConfigUnset({ cwd: app, key: "x-ordinary" });
    });
    let queued: Promise<Effect.Success<typeof writer>> | undefined;
    try {
      await Promise.race([held.promise, owner]);
      queued = run(
        Effect.gen(function* () {
          const events = yield* EventService;
          return yield* writer.pipe(
            Effect.provideService(EventService, {
              ...events,
              publish: (event) =>
                events.publish(event).pipe(
                  Effect.tap(() =>
                    Effect.sync(() => {
                      if (event._tag === "lock.wait") waiting.resolve();
                    }),
                  ),
                ),
            }),
          );
        }).pipe(Effect.provide(Events.layerRuntime)),
      );
      await Promise.race([
        waiting.promise,
        queued.then(() => {
          throw new Error("The config writer completed before the lock holder released.");
        }),
      ]);
    } finally {
      release.resolve();
      await owner;
      await queued;
    }
    expect((await queued)?.changed).toBe(true);
    expect(await Bun.file(file).text()).toBe(
      verb === "set" ? afterHolder.replace("before", "after") : `${original}x-holder: preserved\n`,
    );
  },
);

for (const dryRun of [true, false]) {
  test.each(["set", "unset", "edit"] as const)(
    `%s saves only the Landofile (dryRun=${dryRun})`,
    async (verb) => {
      // Given
      const initial = verb === "unset" ? `${original}${remote}` : original;
      await writeFile(join(app, ".lando.yml"), initial);
      // When
      switch (verb) {
        case "set":
          await run(
            appConfigSet({
              cwd: app,
              key: "includes",
              value: '[{"source":"github:acme/shared","path":"fragment.yml"}]',
              type: "json",
              dryRun,
            }),
          );
          break;
        case "unset":
          await run(appConfigUnset({ cwd: app, key: "lando", dryRun }));
          break;
        case "edit":
          await run(
            appConfigEdit({
              cwd: app,
              dryRun,
              editorRunner: async () => ({ kind: "edited", content: `${original}${remote}` }),
            }),
          );
          break;
      }
      // Then
      expect(await readdir(app)).toEqual([".lando.yml"]);
      const saved = await Bun.file(join(app, ".lando.yml")).text();
      if (dryRun) {
        expect(saved).toBe(initial);
      } else {
        expect(Bun.YAML.parse(saved)).toEqual({
          name: "original",
          ...(verb === "unset" ? {} : {}),
          includes: [{ source: "github:acme/shared", path: "fragment.yml" }],
        });
      }
      expect(clones).toBeGreaterThan(0);
    },
  );
}

test("ordinary load pins after a successful edit", async () => {
  // Given
  await run(
    appConfigEdit({
      cwd: app,
      editorRunner: async () => ({ kind: "edited", content: `${original}${remote}` }),
    }),
  );
  expect(await Bun.file(join(app, ".lando.lock.yml")).exists()).toBe(false);
  // When
  await run(loadLandofileLayers(app, join(app, ".lando.yml")));
  // Then
  expect(await Bun.file(join(app, ".lando.lock.yml")).text()).toContain(`resolved: ${"a".repeat(40)}`);
});

test("unchanged unset does not publish pins", async () => {
  // Given
  await writeFile(join(app, ".lando.yml"), `${original}${remote}`);
  // When
  const result = await run(appConfigUnset({ cwd: app, key: "missing" }));
  // Then
  expect(result.changed).toBe(false);
  expect(await readdir(app)).toEqual([".lando.yml"]);
});

test("linting a saved edit neither fetches nor reports an include the write left unpinned", async () => {
  // Given
  await writeFile(join(app, ".lando.yml"), `${original}${remote}`);
  const set = (value: string) => captureCommandWarnings(appConfigSet({ cwd: app, key: "x-note", value }));
  await run(set("unlinted").pipe(Effect.provide(Events.layerRuntime)));
  const writeClones = clones;
  clones = 0;
  // When
  const { value, warnings } = await run(
    set("linted").pipe(Effect.provide(PluginRegistryLayer.layer), Effect.provide(Events.layerRuntime)),
  );
  // Then
  expect(value.changed).toBe(true);
  expect(clones).toBe(writeClones);
  expect(warnings).toEqual([]);
});

test("a rejected effective candidate does not publish pins", async () => {
  // Given
  const candidate = `name: candidate\n${remote}`;
  await writeFile(join(app, ".lando.local.yml"), "provider: 3\n");
  // When
  const result = await run(
    appConfigEdit({ cwd: app, editorRunner: async () => ({ kind: "edited", content: candidate }) }).pipe(
      Effect.result,
    ),
  );
  // Then
  expect(result).toMatchObject({ _tag: "Failure", failure: { _tag: "LandofileWriteValidationError" } });
  expect(clones).toBeGreaterThan(0);
  expect((await readdir(app)).sort()).toEqual([".lando.local.yml", ".lando.yml"]);
  expect(await Bun.file(join(app, ".lando.yml")).text()).toBe(original);
});

test("inference propagates a pending transaction without recovering it", async () => {
  // Given
  const batch = await interruptManagedFileBatch({ appRoot: app, dataRoot: join(root, "state") });
  // When
  const result = await run(appConfigSet({ cwd: app, key: "lando", value: "4" }).pipe(Effect.result));
  // Then
  expect(result).toMatchObject({
    _tag: "Failure",
    failure: { _tag: "ManagedFileTransactionError", reason: "pending-transaction", phase: "inspect" },
  });
  expect(await Bun.file(join(app, ".lando.yml")).text()).toBe(original);
  expect(await Bun.file(batch.path).text()).toBe(beforeBatch);
  expect(await batch.pending()).toMatchObject({ state: "committing" });
});
