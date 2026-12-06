import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBufferedRendererIO } from "@lando/renderer/io";
import { RuntimeProviderRegistry } from "@lando/sdk/services";
import { makeTestRuntimeProviderRegistry } from "@lando/sdk/test";
import { Effect, Layer, Stream } from "effect";
import { runCli } from "../../src/cli/index.ts";
import { makeScenarioProvider } from "../../src/testing/scenario-provider.ts";

test("plugin start syncs the site and tooling delivers argv from the right directory", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "lando-wordpress-plugin-tooling-"));
  try {
    const scenario = makeScenarioProvider();
    const commands: Array<{ readonly command: readonly string[]; readonly cwd: string | undefined }> = [];
    const providerRegistry = Layer.effect(
      RuntimeProviderRegistry,
      Effect.map(RuntimeProviderRegistry, (registry) =>
        makeTestRuntimeProviderRegistry({
          ...registry,
          select: (target) =>
            Effect.map(registry.select(target), (provider) => ({
              ...provider,
              execStream: (_target, spec) => {
                commands.push({ command: spec.command, cwd: spec.cwd });
                return Stream.make({ exitCode: 0 });
              },
            })),
        }),
      ),
    ).pipe(Layer.provide(scenario.layer));
    const env = {
      ...process.env,
      LANDO_USER_DATA_ROOT: join(cwd, "data"),
      LANDO_USER_CACHE_ROOT: join(cwd, "cache"),
      LANDO_USER_CONF_ROOT: join(cwd, "config"),
    };
    const invoke = async (...argv: readonly string[]) => {
      const io = createBufferedRendererIO({ stdin: "" });
      let exitCode = 0;
      await runCli({
        argv,
        rootUrl: new URL("../../bin/lando.ts", import.meta.url).href,
        context: {
          cwd,
          env,
          io,
          providerRegistry,
          serviceLayers: [scenario.hostServices],
          setExitCode: (code) => {
            exitCode = code;
          },
        },
      });
      expect(exitCode, io.stderr()).toBe(0);
      return io.stdout();
    };

    await invoke(
      "init",
      ".",
      "--recipe=wordpress-plugin",
      "--name=plugin-tooling",
      "--yes",
      "--answer=slug=my-plugin",
      "--answer=wordpress=6.7.1",
    );
    await invoke("start");
    expect(commands).toContainEqual({
      command: [
        "/run/lando/helper/engines/lando-container-helper",
        "wordpress-plugin-sync",
        "plugin",
        "my-plugin",
        "6.7.1",
      ],
      cwd: "/app",
    });
    commands.length = 0;

    await invoke("wordpress-plugin-sync");
    await invoke("phpunit", "--filter", "ExampleTest");
    await invoke("wp", "plugin", "list");
    await invoke("composer", "--version");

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
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});
