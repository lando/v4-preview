import { describe, expect, test } from "bun:test";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeLandoRuntime } from "@lando/core";
import { AbsolutePath } from "@lando/core/schema";
import { ConfigService, HostEnvironment, PathsService, RuntimeCwd } from "@lando/core/services";
import { Effect } from "effect";
import { CliInvocation, processInvocationContext } from "../../src/runtime/invocation-context.ts";

describe("library makeLandoRuntime paths surface", () => {
  test("PathsService is available at bootstrap minimal and resolves roots + a derived path", async () => {
    const dataRoot = await realpath(await mkdtemp(join(tmpdir(), "lando-paths-data-")));
    const cacheRoot = await realpath(await mkdtemp(join(tmpdir(), "lando-paths-cache-")));

    const paths = await Effect.runPromise(
      Effect.gen(function* () {
        return yield* PathsService;
      }).pipe(
        Effect.provide(
          makeLandoRuntime({
            bootstrap: "minimal",
            config: {
              userDataRoot: AbsolutePath.make(dataRoot),
              userCacheRoot: AbsolutePath.make(cacheRoot),
            },
          }),
        ),
      ),
    );

    try {
      expect(paths.roots.userDataRoot).toBe(dataRoot);
      expect(paths.roots.userCacheRoot).toBe(cacheRoot);
      expect(paths.pluginsDir).toBe(join(dataRoot, "plugins"));
      expect(paths.managedFileLedger("app-one")).toBe(
        join(dataRoot, "managed-files", "app-one", "ledger.json"),
      );
      expect(paths.scratchDir).toBe(join(dataRoot, "scratch"));
    } finally {
      await rm(dataRoot, { recursive: true, force: true });
      await rm(cacheRoot, { recursive: true, force: true });
    }
  });

  test("config: root overrides relocate every root for an isolated runtime", async () => {
    const confRoot = await realpath(await mkdtemp(join(tmpdir(), "lando-paths-conf-")));
    const dataRoot = await realpath(await mkdtemp(join(tmpdir(), "lando-paths-data2-")));
    const cacheRoot = await realpath(await mkdtemp(join(tmpdir(), "lando-paths-cache2-")));
    const systemRoot = await realpath(await mkdtemp(join(tmpdir(), "lando-paths-sys-")));

    const paths = await Effect.runPromise(
      Effect.gen(function* () {
        return yield* PathsService;
      }).pipe(
        Effect.provide(
          makeLandoRuntime({
            bootstrap: "minimal",
            config: {
              userConfRoot: AbsolutePath.make(confRoot),
              userDataRoot: AbsolutePath.make(dataRoot),
              userCacheRoot: AbsolutePath.make(cacheRoot),
              systemPluginRoot: AbsolutePath.make(systemRoot),
            },
          }),
        ),
      ),
    );

    try {
      expect(paths.roots.userConfRoot).toBe(confRoot);
      expect(paths.roots.userDataRoot).toBe(dataRoot);
      expect(paths.roots.userCacheRoot).toBe(cacheRoot);
      expect(paths.roots.systemPluginRoot).toBe(systemRoot);
      expect(paths.binDir).toBe(join(dataRoot, "bin"));
      expect(paths.managedFileLedger("app-two")).toBe(
        join(dataRoot, "managed-files", "app-two", "ledger.json"),
      );
      expect(paths.configFile).toBe(join(confRoot, "config.yml"));
    } finally {
      await rm(confRoot, { recursive: true, force: true });
      await rm(dataRoot, { recursive: true, force: true });
      await rm(cacheRoot, { recursive: true, force: true });
      await rm(systemRoot, { recursive: true, force: true });
    }
  });

  test("ConfigService preserves direct root env precedence over config.yml", async () => {
    const confRoot = await realpath(await mkdtemp(join(tmpdir(), "lando-cfg-conf-")));
    const dataRoot = await realpath(await mkdtemp(join(tmpdir(), "lando-cfg-data-")));
    const cacheRoot = await realpath(await mkdtemp(join(tmpdir(), "lando-cfg-cache-")));
    const systemRoot = await realpath(await mkdtemp(join(tmpdir(), "lando-cfg-sys-")));
    await writeFile(
      join(confRoot, "config.yml"),
      [
        "userDataRoot: /from/config/data",
        "userCacheRoot: /from/config/cache",
        "systemPluginRoot: /from/config/system",
      ].join("\n"),
    );

    const previous = {
      conf: process.env.LANDO_USER_CONF_ROOT,
      data: process.env.LANDO_USER_DATA_ROOT,
      cache: process.env.LANDO_USER_CACHE_ROOT,
      system: process.env.LANDO_SYSTEM_PLUGIN_ROOT,
    };
    process.env.LANDO_USER_CONF_ROOT = confRoot;
    process.env.LANDO_USER_DATA_ROOT = dataRoot;
    process.env.LANDO_USER_CACHE_ROOT = cacheRoot;
    process.env.LANDO_SYSTEM_PLUGIN_ROOT = systemRoot;

    try {
      const result = await Effect.runPromise(
        Effect.gen(function* () {
          const config = yield* ConfigService;
          const userCacheRoot = yield* config.get("userCacheRoot");
          const systemPluginRoot = yield* config.get("systemPluginRoot");
          const userDataRoot = yield* config.get("userDataRoot");
          return { userCacheRoot, systemPluginRoot, userDataRoot };
        }).pipe(Effect.provide(makeLandoRuntime({ bootstrap: "minimal" }))),
      );

      expect(result.userCacheRoot).toBe(AbsolutePath.make(cacheRoot));
      expect(result.systemPluginRoot).toBe(AbsolutePath.make(systemRoot));
      expect(result.userDataRoot).toBe(AbsolutePath.make(dataRoot));
    } finally {
      const restore = (key: keyof typeof previous, envKey: string): void => {
        const value = previous[key];
        if (value === undefined) {
          process.env[envKey] = "";
          Reflect.deleteProperty(process.env, envKey);
        } else {
          process.env[envKey] = value;
        }
      };
      restore("conf", "LANDO_USER_CONF_ROOT");
      restore("data", "LANDO_USER_DATA_ROOT");
      restore("cache", "LANDO_USER_CACHE_ROOT");
      restore("system", "LANDO_SYSTEM_PLUGIN_ROOT");
      await rm(confRoot, { recursive: true, force: true });
      await rm(dataRoot, { recursive: true, force: true });
      await rm(cacheRoot, { recursive: true, force: true });
      await rm(systemRoot, { recursive: true, force: true });
    }
  });
});

test("captures a relative embedding cwd against the invocation directory without resolving it eagerly", async () => {
  const base = join(tmpdir(), "captured-invocation");
  const cwd = await Effect.runPromise(
    RuntimeCwd.pipe(
      Effect.provide(makeLandoRuntime({ bootstrap: "minimal", cwd: "nested" })),
      Effect.provideService(CliInvocation, { ...processInvocationContext(), cwd: base }),
    ),
  );
  expect(cwd).toBe(join(base, "nested"));
});

test("embedding runtime retains the same host environment used to bind its invocation paths", async () => {
  const invocation = processInvocationContext();
  const env = { ...invocation.env, LANDO_PATH_PROBE: "invocation" };
  const captured = await Effect.runPromise(
    HostEnvironment.pipe(
      Effect.provide(makeLandoRuntime({ bootstrap: "minimal" })),
      Effect.provideService(CliInvocation, { ...invocation, env }),
    ),
  );
  expect(captured?.LANDO_PATH_PROBE).toBe("invocation");
  const override = await Effect.runPromise(
    HostEnvironment.pipe(
      Effect.provide(makeLandoRuntime({ bootstrap: "minimal" })),
      Effect.provideService(CliInvocation, { ...invocation, env }),
      Effect.provideService(HostEnvironment, { LANDO_PATH_PROBE: "explicit" }),
    ),
  );
  expect(override?.LANDO_PATH_PROBE).toBe("explicit");
});
