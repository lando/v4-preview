import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmod, lstat, mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LandofileRuntimeInputs } from "@lando/landofile/ports";
import { makeLandoPaths } from "@lando/paths";
import { ManagedFileTransactionError } from "@lando/sdk/errors";
import { EventService, ManagedFileTransactionGuard, PathsService, StateStore } from "@lando/sdk/services";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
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
let store = makeStateStore({
  privateFileAccess: { enforce: async () => undefined, verify: async () => undefined },
});

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "lando-app-config-candidate-"));
  app = join(root, "app");
  await mkdir(app);
  await writeFile(join(app, ".lando.yml"), original);
  clones = 0;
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
  return ManagedFileTransactionGuard.of({
    assertReadable: () =>
      Effect.promise(async () => {
        const content = contents(++checks);
        if (content !== undefined) await writeFile(file, content);
      }),
    ensureConsistent: () => Effect.die("Candidate must not recover"),
    pending: () => Effect.succeed(null),
  });
};

test("edit merges again with an external save observed during candidate validation", async () => {
  const file = join(app, ".lando.yml");
  const external = `${original}x-external: preserved\n`;
  // The third readiness check runs inside candidate validation, after the save's own comparison.
  const guard = externalSaves(file, (check) => (check === 3 ? external : undefined));
  const outcome = await run(
    appConfigEdit({
      cwd: app,
      editorRunner: async ({ content }) => ({ kind: "edited", content: `x-editor: yes\n${content}` }),
    }).pipe(Effect.provideService(ManagedFileTransactionGuard, guard)),
  );
  expect(outcome).toMatchObject({ changed: true, merged: true });
  expect(await Bun.file(file).text()).toBe(`x-editor: yes\n${external}`);
});

test("edit stops merging after three attempts when the file keeps changing", async () => {
  const file = join(app, ".lando.yml");
  const buffer = `x-editor: yes\n${original}`;
  const guard = externalSaves(file, (check) =>
    check >= 3 ? `${original}x-external: "${check}"\n` : undefined,
  );
  const outcome = await run(
    appConfigEdit({ cwd: app, editorRunner: async () => ({ kind: "edited", content: buffer }) }).pipe(
      Effect.provideService(ManagedFileTransactionGuard, guard),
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
  expect(await Bun.file(file).text()).toMatch(/^name: original\nruntime: 4\nx-external: "\d+"\n$/u);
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
    let checks = 0;
    const guard = ManagedFileTransactionGuard.of({
      assertReadable: () =>
        Effect.promise(async () => {
          if (++checks === 2) await writeFile(file, external);
        }),
      ensureConsistent: () => Effect.die("Candidate must not recover"),
      pending: () => Effect.succeed(null),
    });
    const mutation = Effect.gen(function* () {
      if (verb === "unset") {
        return yield* appConfigUnset({ cwd: app, key: "x-ordinary" });
      }
      return yield* appConfigSet({ cwd: app, key: "x-ordinary", value: "after", type: "string" });
    });
    const outcome = await run(mutation.pipe(Effect.provideService(ManagedFileTransactionGuard, guard)));
    expect(outcome.changed).toBe(true);
    expect(await Bun.file(file).text()).toBe(
      verb === "unset"
        ? `${original}x-external: preserved\n`
        : `${original}x-ordinary: after\nx-external: preserved\n`,
    );
    expect((await readdir(app)).some((name) => name.startsWith(".lando.yml.tmp-"))).toBe(false);
  },
);

test("app config set gives up when the file keeps changing during validation", async () => {
  const file = join(app, ".lando.yml");
  let checks = 0;
  const guard = ManagedFileTransactionGuard.of({
    assertReadable: () =>
      Effect.promise(async () => {
        if (++checks >= 2) await writeFile(file, `${original}x-external: ${checks}\n`);
      }),
    ensureConsistent: () => Effect.die("Candidate must not recover"),
    pending: () => Effect.succeed(null),
  });
  const outcome = await run(
    appConfigSet({ cwd: app, key: "x-ordinary", value: "after" }).pipe(
      Effect.provideService(ManagedFileTransactionGuard, guard),
      Effect.result,
    ),
  );
  expect(outcome).toMatchObject({
    _tag: "Failure",
    failure: {
      _tag: "ConfigWriteConflictError",
      message: "The app Landofile kept changing during `lando app:config set`.",
    },
  });
  expect(await Bun.file(file).text()).toBe(`${original}x-external: ${checks}\n`);
});

test("parallel config writes under one inherited lock each land on the other's result", async () => {
  const readyToRead = Promise.withResolvers<void>();
  const readyToValidate = Promise.withResolvers<void>();
  let checks = 0;
  const guard = ManagedFileTransactionGuard.of({
    assertReadable: () =>
      Effect.promise(async () => {
        const check = ++checks;
        if (check === 2) readyToRead.resolve();
        if (check === 4) readyToValidate.resolve();
        await (check <= 2 ? readyToRead.promise : readyToValidate.promise);
      }),
    ensureConsistent: () => Effect.die("Candidate must not recover"),
    pending: () => Effect.succeed(null),
  });
  const results = await run(
    withAppMutationLock(
      { id: "fixture", root: app, kind: "user" },
      Effect.forEach(
        ["x-first", "x-second"],
        (key) => Effect.result(appConfigSet({ cwd: app, key, value: "written", type: "string" })),
        { concurrency: "unbounded" },
      ),
    ).pipe(Effect.provideService(ManagedFileTransactionGuard, guard)),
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

test("inference propagates a pending transaction without recovering it", async () => {
  // Given
  const guard = ManagedFileTransactionGuard.of({
    assertReadable: () =>
      Effect.fail(
        new ManagedFileTransactionError({
          reason: "pending-transaction",
          phase: "inspect",
          path: app,
          cause: "invariant",
          remediation: "Recover the transaction with an ordinary load.",
        }),
      ),
    ensureConsistent: () => Effect.die("Candidate must not recover"),
    pending: () => Effect.succeed({ id: "pending", state: "prepared", action: "recover", targets: [] }),
  });
  // When
  const result = await run(
    appConfigSet({ cwd: app, key: "runtime", value: "4" }).pipe(
      Effect.provideService(ManagedFileTransactionGuard, guard),
      Effect.result,
    ),
  );
  // Then
  expect(result).toMatchObject({
    _tag: "Failure",
    failure: { _tag: "ManagedFileTransactionError", reason: "pending-transaction", phase: "inspect" },
  });
  expect(await Bun.file(join(app, ".lando.yml")).text()).toBe(original);
});
