import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBufferedRendererIO } from "@lando/renderer/io";
import { RuntimeProviderRegistry } from "@lando/sdk/services";
import { makeTestRuntimeProviderRegistry } from "@lando/sdk/test";
import { Effect, Layer, Stream } from "effect";
import { runCli } from "../../src/cli/index.ts";
import { makeScenarioProvider } from "../../src/testing/scenario-provider.ts";

test.each(["success", "failure"])("contrib start and tooling after sync %s", async (sync) => {
  const cwd = await mkdtemp(join(tmpdir(), "lando-contrib-tooling-"));
  try {
    const scenario = makeScenarioProvider();
    const commands: Array<{ readonly command: readonly string[]; readonly cwd: string | undefined }> = [];
    const providerRegistry = Layer.effect(
      RuntimeProviderRegistry,
      Effect.map(RuntimeProviderRegistry, (registry) =>
        makeTestRuntimeProviderRegistry({
          base: registry,
          select: (target) =>
            Effect.map(registry.select(target), (provider) => ({
              ...provider,
              execStream: (_target, spec) => {
                commands.push({ command: spec.command, cwd: spec.cwd });
                if (sync === "failure" && spec.command[0] === "lando-drupal-contrib-sync") {
                  const output =
                    "curl error 60 while downloading https://api.github.com/repos/fixture?token=private-value: certificate hostname mismatch\nDrupal contrib sync: Composer create-project failed";
                  return Stream.make(
                    { kind: "stderr" as const, chunk: new TextEncoder().encode(output) },
                    { exitCode: 1 },
                  );
                }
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
      expect(exitCode, io.stderr() || io.stdout()).toBe(0);
      return io.stdout();
    };

    await invoke(
      "init",
      ".",
      "--recipe=drupal-contrib",
      "--name=contrib-tooling",
      "--yes",
      "--answer=project=my_module",
      "--answer=drupal=11.4",
    );
    // The fixture supplies Composer commands through execStream, without real build downloads.
    await writeFile(join(cwd, ".lando.local.yml"), "services:\n  appserver:\n    composer: false\n");
    const output = await invoke("start", "--format=json");
    // post-start runs the sync task with the constraint as one argument.
    expect(commands).toContainEqual({
      command: ["lando-drupal-contrib-sync", "module", "my_module", "11.4"],
      cwd: "/app",
    });
    if (sync === "failure") {
      expect(JSON.parse(output.trim().split("\n").at(-1) ?? "{}").envelope).toMatchObject({
        ok: true,
        warnings: expect.arrayContaining([
          expect.objectContaining({
            code: "LANDO_EVENT_STEP_FAILED",
            context: expect.objectContaining({ event: "post-start" }),
            message: expect.stringMatching(
              /curl error 60.*api[.]github[.]com.*certificate hostname mismatch[\s\S]*Composer create-project failed/,
            ),
          }),
        ]),
      });
      expect(output).not.toContain("private-value");
      return;
    }
    expect(output).not.toContain("LANDO_EVENT_STEP_FAILED");
    commands.length = 0;

    await invoke("drupal-contrib-sync");
    await invoke("phpunit", "--filter", "ExampleUnitTest", "tests/src/Unit");
    await invoke("phpcs", "--version");
    await invoke("drush", "status");
    await invoke("dr", "status");

    const extension = "/app/web/modules/custom/my_module";
    expect(commands).toEqual([
      { command: ["lando-drupal-contrib-sync", "module", "my_module", "11.4"], cwd: "/app" },
      {
        command: [
          "/app/vendor/bin/phpunit",
          "-c",
          "/app/web/core",
          "--filter",
          "ExampleUnitTest",
          "tests/src/Unit",
        ],
        cwd: extension,
      },
      {
        command: ["sh", "-c", expect.any(String), "drupal-local", "phpcs", "--version"],
        cwd: extension,
      },
      {
        command: ["sh", "-c", expect.any(String), "drupal-local", "drush", "status"],
        cwd: "/app",
      },
      {
        command: ["sh", "-c", expect.any(String), "drupal-local", "dr", "status"],
        cwd: "/app",
      },
    ]);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});
