import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireColdConfig } from "@lando/paths";
import * as configSources from "@lando/paths/config-sources";
import { createBufferedRendererIO } from "@lando/renderer/io";
import { Telemetry } from "@lando/sdk/services";
import { Context, Effect, Layer, Option, Schema } from "effect";
import { metaConfigSpec, updateSpec } from "../../src/cli/command-specs/meta-basic.ts";
import { resolveCompiledCommandRuntime, runCompiledCommand } from "../../src/cli/compiled-runtime.ts";
import { DEFAULT_CLI_OUTPUT_SELECTION } from "../../src/cli/invocation-selections.ts";
import { CliInvocation, processInvocationContext } from "../../src/runtime/invocation-context";
import { makeLandoRuntime } from "../../src/runtime/layer.ts";
import { withEnvVar } from "../_support/temp-cwd.ts";
import { makeRecordingHarness } from "./pre-command-failure-fixture.ts";

const resultSchema = Schema.Struct({ ok: Schema.Boolean });
const plainSelections = {
  ...DEFAULT_CLI_OUTPUT_SELECTION,
  rendererMode: "plain" as const,
  resultFormat: "text" as const,
};
const runtimeFor = (
  bootstrap: "minimal" | "plugins" | "commands",
  eventLayer: ReturnType<typeof makeRecordingHarness>["layer"],
) => makeLandoRuntime({ bootstrap, plugins: { layers: [eventLayer] } });

beforeEach(() => {
  process.exitCode = 0;
});

afterEach(() => {
  process.exitCode = 0;
});

describe("compiled bootstrap lifecycle", () => {
  test("default promotion uses the invocation telemetry policy without reading config again", async () => {
    const root = await mkdtemp(join(tmpdir(), "lando-promoted-mcp-"));
    try {
      await Bun.write(join(root, "config.yml"), 'notify:\n  commands: ["meta:mcp"]\n');
      const env = {
        LANDO_USER_CONF_ROOT: root,
        LANDO_USER_DATA_ROOT: join(root, "data"),
        LANDO_USER_CACHE_ROOT: join(root, "cache"),
        LANDO_CONFIG__TELEMETRY__ENABLED: "false",
      };
      using reads = spyOn(configSources, "readGlobalConfigSources");
      const { coldConfig } = acquireColdConfig({ env });
      const invocation = { ...processInvocationContext(), cwd: root, env, coldConfig };
      const runtime = await withEnvVar("LANDO_USER_CONF_ROOT", root, async () =>
        resolveCompiledCommandRuntime("meta:mcp", "plugins", Layer.empty, undefined, invocation),
      );
      const services = await Effect.runPromise(
        Effect.scoped(Layer.build(runtime)).pipe(Effect.provideService(CliInvocation, invocation)),
      );
      expect(Option.getOrUndefined(Context.getOption(services, Telemetry))?.enabled).toBe(false);
      expect(
        reads.mock.calls.filter(
          ([request]) => request.sources.user && request.env.LANDO_USER_CONF_ROOT === root,
        ),
      ).toHaveLength(1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("compiled dispatch emits the canonical minimal sequence", async () => {
    const compiled = makeRecordingHarness();
    await runCompiledCommand(
      Effect.succeed({ ok: true }),
      runtimeFor("minimal", compiled.layer),
      () => undefined,
      {
        commandId: "meta:config",
        spec: metaConfigSpec,
        selections: plainSelections,
        invocation: { commandId: "meta:config", argv: [], args: {}, flags: {}, cwd: process.cwd() },
        io: createBufferedRendererIO(),
        resultSchema,
      },
    );

    const compiledTags = compiled.events.map((event) => event._tag);
    expect(compiledTags).toEqual([
      "pre-bootstrap-minimal",
      "post-bootstrap-minimal",
      "post-bootstrap",
      "ready",
      "cli-meta:config-init",
      "cli-meta:config-run",
      "before-exit",
    ]);
  });

  test("compiled meta:update promotion emits one canonical commands sequence", async () => {
    // Given: compiled dispatch receives the declared plugins runtime for a promoted command.
    const compiled = makeRecordingHarness();

    // When: compiled dispatch promotes execution to the commands runtime.
    await runCompiledCommand(
      Effect.succeed({ ok: true }),
      runtimeFor("plugins", compiled.layer),
      () => undefined,
      {
        commandId: "meta:update",
        spec: updateSpec,
        selections: plainSelections,
        invocation: { commandId: "meta:update", argv: [], args: {}, flags: {}, cwd: process.cwd() },
        io: createBufferedRendererIO(),
        resultSchema,
        runtimeForBootstrap: () => runtimeFor("commands", compiled.layer),
      },
    );

    // Then: promotion emits exactly one canonical commands lifecycle stream.
    const compiledTags = compiled.events.map((event) => event._tag);
    expect(compiledTags).toEqual([
      "pre-bootstrap-minimal",
      "post-bootstrap-minimal",
      "pre-bootstrap-plugins",
      "post-bootstrap-plugins",
      "pre-bootstrap-commands",
      "post-bootstrap-commands",
      "post-bootstrap",
      "ready",
      "cli-meta:update-init",
      "cli-meta:update-run",
      "before-exit",
    ]);
  });
});
