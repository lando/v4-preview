import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmod, lstat, mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LandofileRuntimeInputs } from "@lando/landofile/ports";
import { makeLandoPaths } from "@lando/paths";
import { EventService, PathsService, StateStore } from "@lando/sdk/services";
import { makeStateStore } from "@lando/state-store/service";
import { Effect } from "effect";
import { installEngineComposition } from "../../src/composition.ts";
import { appConfigEdit, appConfigSet, appConfigUnset } from "../../src/operations/app-config-write.ts";
import { withAppMutationLock } from "../../src/operations/app-mutation-lock.ts";
import * as Events from "../../src/services/event-service.ts";
import { loadLandofileLayers } from "../../src/services/landofile-live.ts";

const previous = globalThis.__landoEngineCompositionInputs;
let root = "";
let app = "";
const original = "name: original\nruntime: 4\n";
const remote = "includes:\n  - source: github:acme/shared\n    path: fragment.yml\n";
let clones = 0;
let store = makeStateStore();

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "lando-app-config-candidate-"));
  app = join(root, "app");
  await mkdir(app);
  await writeFile(join(app, ".lando.yml"), original);
  clones = 0;
  const cacheRoot = join(root, "cache");
  store = makeStateStore({
    roots: {
      userConfRoot: cacheRoot,
      userCacheRoot: cacheRoot,
      userDataRoot: cacheRoot,
      systemPluginRoot: cacheRoot,
    },
  });
  const inputs: LandofileRuntimeInputs = {
    templates: { modules: [] },
    stateStore: store,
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
    landofileRuntimeInputs: inputs,
    landofileSourcePorts: () => ({ sources: inputs.ports.sources }),
    hostProxyWorkerEntry: () => ({
      execPath: process.execPath,
      entryPath: undefined,
      bunSourceEntryPath: "unused",
    }),
    resolveContainerHelper: () => Effect.die("Unused container helper"),
  });
});
afterEach(async () => {
  globalThis.__landoEngineCompositionInputs = previous;
  await rm(root, { recursive: true, force: true });
});

type ConfigTestServices = StateStore | PathsService;
const run = <A, E>(effect: Effect.Effect<A, E, ConfigTestServices>) =>
  Effect.runPromise(
    effect.pipe(
      Effect.provideService(StateStore, store),
      Effect.provideService(PathsService, makeLandoPaths({ userDataRoot: join(root, "state") })),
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
    for (const [index, verb] of ["set", "unset", "edit"].entries())
      expect(outcomes[index]).toMatchObject({
        _tag: "Failure",
        failure: {
          _tag: "NotImplementedError",
          message: `\`lando app:config ${verb}\` does not write through the symbolic link at ${file}.`,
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
  "edit refuses and saves a recovery buffer when app config %s changes the file while the editor is open",
  async (verb) => {
    const file = join(app, ".lando.yml");
    const before = `${original}x-ordinary: before\n`;
    const buffer = `x-editor: yes\n${before}`;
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
        message: "The app Landofile changed while the editor was open, so nothing was saved.",
        remediation: `Your edits are saved at ${recoveryFile}. Run \`lando app:config edit\` again and apply them to the current file.`,
      },
    });
    expect(await Bun.file(file).text()).toBe(verb === "set" ? before.replace("before", "after") : original);
  },
);

test.each([
  ["an untouched buffer", (content: string) => content],
  ["a buffer repeating the other change", (content: string) => content.replace("before", "after")],
] as const)("edit succeeds as a no-op for %s after a concurrent change", async (_label, edit) => {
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

// A read-only directory blocks the write only for a non-root POSIX user.
test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "an edit that can't be written fails with the write error",
  async () => {
    const file = join(app, ".lando.yml");
    try {
      const outcome = await run(
        appConfigEdit({
          cwd: app,
          editorRunner: async ({ content }) => {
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
    expect(await Bun.file(file).text()).toBe(original);
  },
);

test("a dry-run edit detects a concurrent change, keeps the recovery buffer, and leaves the file untouched", async () => {
  const file = join(app, ".lando.yml");
  const before = `${original}x-ordinary: before\n`;
  const buffer = `x-editor: yes\n${before}`;
  await writeFile(file, before);
  const outcome = await run(
    appConfigEdit({
      cwd: app,
      dryRun: true,
      editorRunner: async () => {
        await run(appConfigSet({ cwd: app, key: "x-ordinary", value: "after" }));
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
      file,
      recoveryFile: join(recoveryDir(), kept[0]?.name ?? ""),
    },
  });
  expect(await Bun.file(file).text()).toBe(before.replace("before", "after"));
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
          await run(appConfigUnset({ cwd: app, key: "runtime", dryRun }));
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
          ...(verb === "unset" ? {} : { runtime: 4 }),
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

test("a rejected effective candidate does not publish pins", async () => {
  // Given
  const candidate = `name: candidate\n${remote}`;
  await writeFile(join(app, ".lando.local.yml"), "runtime: wrong\n");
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
