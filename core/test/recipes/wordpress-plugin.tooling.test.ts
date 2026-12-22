import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBufferedRendererIO } from "@lando/renderer/io";
import { RuntimeProviderRegistry } from "@lando/sdk/services";
import { makeTestRuntimeProviderRegistry } from "@lando/sdk/test";
import { Effect, Layer } from "effect";
import { runCli } from "../../src/cli/index.ts";
import { makeScenarioProvider } from "../../src/testing/scenario-provider.ts";

type RecordedCommand = { readonly command: readonly string[]; readonly cwd: string | undefined };

const makeFixture = async (dispatch = runCli) => {
  const root = await mkdtemp(join(tmpdir(), "lando-wordpress-plugin-tooling-"));
  const controller = new AbortController();
  const commands: RecordedCommand[] = [];
  const scenario = makeScenarioProvider();
  let pending: Promise<void> | undefined;
  let disposal: Promise<void> | undefined;
  const providerRegistry = Layer.effect(
    RuntimeProviderRegistry,
    Effect.map(RuntimeProviderRegistry, (registry) =>
      makeTestRuntimeProviderRegistry({
        base: registry,
        select: (target) =>
          Effect.map(registry.select(target), (provider) => ({
            ...provider,
            execStream: (target, spec) => {
              commands.push({ command: [...spec.command], cwd: spec.cwd });
              return provider.execStream(target, spec);
            },
          })),
      }),
    ),
  ).pipe(Layer.provide(scenario.layer));
  const env = {
    ...process.env,
    LANDO_USER_DATA_ROOT: join(root, "data"),
    LANDO_USER_CACHE_ROOT: join(root, "cache"),
    LANDO_USER_CONF_ROOT: join(root, "config"),
    LANDO_SYSTEM_PLUGIN_ROOT: join(root, "system-plugins"),
  };
  return {
    root,
    run: async (...argv: readonly string[]) => {
      controller.signal.throwIfAborted();
      if (pending !== undefined) throw new Error("Recipe fixture already has an active invocation.");
      const offset = commands.length;
      const io = createBufferedRendererIO({ stdin: "" });
      let exitCode = 0;
      pending = dispatch({
        argv,
        rootUrl: new URL("../../bin/lando.ts", import.meta.url).href,
        signal: controller.signal,
        context: {
          cwd: root,
          env,
          io,
          providerRegistry,
          serviceLayers: [scenario.hostServices],
          setExitCode: (code) => {
            exitCode = code;
          },
        },
      });
      try {
        await pending;
        controller.signal.throwIfAborted();
        return { commands: commands.slice(offset), exitCode, stderr: io.stderr() };
      } finally {
        pending = undefined;
      }
    },
    close: () => {
      controller.abort();
      disposal ??= (async () => {
        try {
          await pending;
        } finally {
          await rm(root, { recursive: true, force: true });
        }
      })();
      return disposal;
    },
  };
};

type Fixture = Awaited<ReturnType<typeof makeFixture>>;

describe("wordpress-plugin tooling", () => {
  let fixture: Fixture | undefined;

  afterAll(async () => {
    await fixture?.close();
  });

  // Keep init and start in separately bounded setup phases; the contract stays sequential.
  // Each phase boots the whole CLI in process, so a loaded host exceeds Bun's 5 s default.
  beforeAll(async () => {
    fixture = await makeFixture();
    const result = await fixture.run(
      "init",
      ".",
      "--recipe=wordpress-plugin",
      "--name=plugin-tooling",
      "--yes",
      "--answer=slug=my-plugin",
      "--answer=wordpress=6.7.1",
    );
    expect(result.exitCode, result.stderr).toBe(0);
  }, 60_000);

  describe("started plugin", () => {
    let startCommands: readonly RecordedCommand[];
    const invoke = async (...argv: readonly string[]) => {
      if (fixture === undefined) throw new Error("Recipe fixture was not initialized.");
      const result = await fixture.run(...argv);
      expect(result.exitCode, result.stderr).toBe(0);
      return result.commands;
    };

    beforeAll(async () => {
      startCommands = await invoke("start");
    }, 60_000);

    test("start syncs the site and tooling delivers argv from the right directory", async () => {
      expect(startCommands).toContainEqual({
        command: [
          "/run/lando/helper/engines/lando-container-helper",
          "wordpress-plugin-sync",
          "plugin",
          "my-plugin",
          "6.7.1",
        ],
        cwd: "/app",
      });

      const commands = [
        ...(await invoke("wordpress-plugin-sync")),
        ...(await invoke("phpunit", "--filter", "ExampleTest")),
        ...(await invoke("wp", "plugin", "list")),
        ...(await invoke("composer", "--version")),
      ];

      const extension = "/app/wp-content/plugins/my-plugin";
      expect(commands).toEqual([
        {
          command: [
            "/run/lando/helper/engines/lando-container-helper",
            "wordpress-plugin-sync",
            "plugin",
            "my-plugin",
            "6.7.1",
          ],
          cwd: "/app",
        },
        {
          command: ["sh", "-c", expect.any(String), "php-local", "phpunit", "--filter", "ExampleTest"],
          cwd: extension,
        },
        { command: ["sh", "-c", 'wp "$@"', "lando-tooling", "plugin", "list"], cwd: "/app" },
        { command: ["sh", "-c", 'composer "$@"', "lando-tooling", "--version"], cwd: extension },
      ]);
    }, 60_000);
  });
});

const bounded = <A>(promise: Promise<A>) =>
  Effect.runPromise(Effect.promise(() => promise).pipe(Effect.timeout("2 seconds")));

test("fixture delegates failures, isolates roots and awaits cancellation before deletion", async () => {
  const entered = Promise.withResolvers<void>();
  const finalizing = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const local = await makeFixture();
  let held: Fixture | undefined;
  try {
    held = await makeFixture(async ({ signal }) => {
      if (signal === undefined) throw new Error("Missing cancellation signal.");
      entered.resolve();
      await new Promise<void>((resolve) =>
        signal.addEventListener(
          "abort",
          () => {
            finalizing.resolve();
            void release.promise.then(resolve);
          },
          { once: true },
        ),
      );
    });
    await Bun.write(
      join(local.root, ".lando.yml"),
      "name: fixture-local\nservices:\n  appserver:\n    type: lando\n    image: alpine:3.21\n",
    );
    const failed = await local.run("exec", "appserver", "--", "true");
    expect(failed.exitCode).not.toBe(0);
    expect(failed.stderr).toContain("ServiceNotFoundError");
    expect(failed.commands).toHaveLength(1);
    const captured = structuredClone(failed.commands);
    const marker = join(held.root, "retained");
    await Bun.write(marker, "pending fixture");
    const outcome = held.run("version").then(
      () => "completed",
      () => "aborted",
    );
    await bounded(entered.promise);
    let closed = false;
    const closing = held.close().then(() => {
      closed = true;
    });
    await bounded(finalizing.promise);
    expect(closed).toBe(false);
    expect(await Bun.file(marker).text()).toBe("pending fixture");
    await expect(held.run("version")).rejects.toThrow();
    release.resolve();
    await bounded(closing);
    expect(await bounded(outcome)).toBe("aborted");
    expect(await Bun.file(marker).exists()).toBe(false);
    const independent = await local.run("version");
    expect(independent.exitCode, independent.stderr).toBe(0);
    expect(independent.commands).toEqual([]);
    expect(await Bun.file(join(local.root, ".lando.yml")).exists()).toBe(true);
    expect(failed.commands).toEqual(captured);
  } finally {
    release.resolve();
    await Promise.all([local.close(), held?.close()]);
  }
});
