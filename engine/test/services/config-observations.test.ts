import { expect, test } from "bun:test";
import { resolve } from "node:path";
import { Effect } from "effect";
import * as config from "../../src/services/config.ts";
import * as observations from "../../src/services/config-observations.ts";

test("config readers share the ordinary source service and honor its per-runtime policy", () => {
  expect(observations.GlobalConfigSources).toBe(config.GlobalConfigSources);
  expect(observations.hostConfigReadPolicy).toBe(config.hostConfigReadPolicy);
  expect(observations.trustEnvironment).toBe(config.trustEnvironment);

  const home = resolve("explicit-home");
  const env = { HOME: resolve("environment-home") };
  const read = Effect.all([observations.hostConfigReadPolicy, observations.trustEnvironment(env)]);
  expect(Effect.runSync(read)).toEqual([undefined, env]);
  for (const enabled of [false, true]) {
    const result = Effect.runSync(
      read.pipe(
        Effect.provideService(config.GlobalConfigSources, {
          env,
          sources: { env: enabled, user: !enabled },
          rootOverrides: { home },
        }),
      ),
    );
    const visible = enabled ? env : {};
    expect(result).toEqual([{ env: visible, home, user: !enabled }, visible]);
  }
});

test("reading captured configuration does not import command discovery or physical plugins", () => {
  // The test runner has already imported config. Observe a fresh module cache instead.
  const result = Bun.spawnSync({
    cmd: [
      process.execPath,
      "-e",
      `
      const readers = [
        "./services/landofile-live.ts", "./global-app/ensure-cache.ts",
        "./providers/host-provider.ts", "./planner/global-network-trust.ts",
        "./services/build-proxy.ts", "./services/runtime-network.ts",
      ];
      for (const reader of readers) await import(reader);
      const loaded = (file) => Object.hasOwn(require.cache, require.resolve(file));
      if (!loaded("./services/config-observations.ts")) throw Error("No config reader loaded");
      const discovery = ["./services/config.ts", "./config/config-command-ids.ts", "./plugins/module-cache.ts"];
      for (const file of discovery) {
        if (loaded(file)) throw Error("Unexpected cold import: " + file);
      }
      const readersFirst = await import("./services/config-observations.ts");
      const ordinary = await import("./services/config.ts");
      for (const file of discovery) {
        if (!loaded(file)) throw Error("Missing ordinary import: " + file);
      }
      if (readersFirst.GlobalConfigSources !== ordinary.GlobalConfigSources) throw Error("Split config identity");
    `,
    ],
    cwd: resolve(import.meta.dir, "../../src"),
    env: {},
  });
  expect(result.stderr.toString()).toBe("");
  expect(result.exitCode).toBe(0);
});
