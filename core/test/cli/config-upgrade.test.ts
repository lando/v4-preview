import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PluginContributionGraph } from "@lando/engine/plugins/contribution-graph";
import { deriveToolInputSchema, validateToolInput } from "@lando/mcp/registry";
import { makeLandoPaths } from "@lando/paths";
import { createBufferedRendererIO } from "@lando/renderer/io";
import {
  CommandInputValidationError,
  ConfigUpgradeWriteDeniedError,
  McpToolInputError,
} from "@lando/sdk/errors";
import { PluginManifest } from "@lando/sdk/schema";
import { PathsService, Renderer } from "@lando/sdk/services";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { makeTestStateStore } from "@lando/state-store/testing";
import { Context, Effect, Layer, Result, Schema } from "effect";
import {
  appConfigUpgradeSpec,
  validateAppConfigUpgradeInput,
} from "../../src/cli/command-specs/app-config.ts";
import { StartCommandOverride, startSpec } from "../../src/cli/command-specs/app-lifecycle.ts";
import { renderConfigUpgradeResult } from "../../src/cli/commands/app-config-upgrade.ts";
import { maybePublishConfigUpgradeNotice } from "../../src/cli/commands/config-upgrade-notice.ts";
import { configUpgradeFindings } from "../../src/cli/commands/doctor-config-upgrades.ts";
import { mcpRegistryFromBuiltIns } from "../../src/cli/commands/meta/mcp.ts";
import { DEFAULT_CLI_OUTPUT_SELECTION } from "../../src/cli/invocation-selections.ts";
import { CliInvocation, processInvocationContext } from "../../src/runtime/invocation-context.ts";
import { loadedBuiltIns } from "../_support/built-in-specs.ts";
import * as TestLandofileServiceLayer from "../_support/landofile-layer.ts";
import { recordingRenderer } from "./run-output-fixture.ts";
import { lastEnvelope, makeFixture, runSource, sourceCliTestTimeout } from "./subprocess-support.ts";

const FIXTURE_ID = "fixture.example-env";
const fixtureUpgrade = {
  id: FIXTURE_ID,
  reason: "Set a fixture environment key on matching PHP 8.3 services.",
  docsUrl: "https://example.invalid/fixture-upgrade",
  appliesTo: {
    serviceTypes: ["php"],
    versions: ["8.3"],
    fields: { "environment.LANDO_FIXTURE_UPGRADE": { absent: true as const } },
    image: "stock" as const,
  },
  changes: [{ op: "set" as const, path: "environment.LANDO_FIXTURE_UPGRADE", value: "1" }],
  rebuild: true,
};

const fixtureManifest = Schema.decodeSync(PluginManifest)({
  name: "@lando/fixture-upgrade",
  version: "1.0.0",
  api: 4,
});

const phpApp = `name: fixture-upgrade
services:
  web:
    type: php:8.3
`;

let root = "";
let previousCwd = "";
beforeEach(async () => {
  previousCwd = process.cwd();
  root = await realpath(await mkdtemp(join(tmpdir(), "lando-core-config-upgrade-")));
  await Bun.write(join(root, ".lando.yml"), phpApp);
  process.chdir(root);
});
afterEach(async () => {
  process.chdir(previousCwd);
  await rm(root, { recursive: true, force: true });
});

const graph = PluginContributionGraph.of({
  plugins: [
    {
      source: "bundled",
      manifest: fixtureManifest,
      entry: { name: fixtureManifest.name, manifest: fixtureManifest, configUpgrades: [fixtureUpgrade] },
    },
  ],
  globalPlugins: [],
  certificateAuthorities: [],
  commands: [],
  hostContext: Context.empty(),
});

const startedApp = { app: "fixture-upgrade", servicesStarted: [] };

const withUpgradeRuntime = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  options: {
    readonly state: ReturnType<typeof makeTestStateStore>;
    readonly renderer: ReturnType<typeof recordingRenderer>["renderer"];
    readonly isTTY?: boolean;
    readonly env?: Readonly<Record<string, string | undefined>>;
    readonly start?: Effect.Effect<typeof startedApp, unknown>;
  },
) => {
  const provided = effect.pipe(
    Effect.provideService(Renderer, options.renderer),
    Effect.provideService(CliInvocation, {
      io: {
        isTTY: options.isTTY ?? true,
        writeStdout: () => undefined,
        writeStderr: () => undefined,
      },
      env: options.env ?? {},
      cwd: root,
      setExitCode: () => undefined,
    }),
    Effect.provide(PrivateFileAccessService.layer),
    Effect.provide(TestLandofileServiceLayer.layer),
    Effect.provide(options.state.layer),
    Effect.provideService(PathsService, makeLandoPaths({ userDataRoot: join(root, ".state") })),
    Effect.provideService(PluginContributionGraph, graph),
  );
  return (
    options.start === undefined
      ? provided
      : provided.pipe(
          Effect.provideService(
            StartCommandOverride,
            options.start as unknown as Effect.Effect<typeof startedApp>,
          ),
        )
  ) as Effect.Effect<A, E>;
};

const warned = (transcript: ReturnType<typeof recordingRenderer>["transcript"]) =>
  transcript.some((entry) => entry.channel === "message" && String(entry.chunk).includes(FIXTURE_ID));

test("renderConfigUpgradeResult lists, applies, and asks for rebuild", () => {
  expect(renderConfigUpgradeResult({ upgrades: [] })).toBe("No recommended Landofile upgrades.");
  expect(
    renderConfigUpgradeResult({
      upgrades: [
        {
          id: FIXTURE_ID,
          reason: fixtureUpgrade.reason,
          rebuild: true,
          services: ["web"],
          status: "pending",
          command: `lando app:config:upgrade ${FIXTURE_ID}`,
        },
      ],
    }),
  ).toContain(`lando app:config:upgrade ${FIXTURE_ID}`);
  expect(
    renderConfigUpgradeResult({
      id: FIXTURE_ID,
      changed: true,
      dryRun: false,
      rebuild: true,
      file: ".lando.yml",
      services: ["web"],
    }),
  ).toBe("Updated .lando.yml.\nRun lando rebuild to use it.");
  expect(renderConfigUpgradeResult({ id: FIXTURE_ID, dismissed: true })).toContain(FIXTURE_ID);
});

test("dismiss without an id is a usage error", () => {
  expect(validateAppConfigUpgradeInput({ flags: { dismiss: true }, args: {}, hostIo: "cli" })).toBeInstanceOf(
    CommandInputValidationError,
  );
});

test("the start notice prints once on an interactive CLI run", async () => {
  const state = makeTestStateStore();
  const first = recordingRenderer({ isTTY: true });
  await Effect.runPromise(
    withUpgradeRuntime(maybePublishConfigUpgradeNotice({ hostIo: "cli" }), {
      state,
      renderer: first.renderer,
    }),
  );
  expect(warned(first.transcript)).toBe(true);

  const second = recordingRenderer({ isTTY: true });
  await Effect.runPromise(
    withUpgradeRuntime(maybePublishConfigUpgradeNotice({ hostIo: "cli" }), {
      state,
      renderer: second.renderer,
    }),
  );
  expect(warned(second.transcript)).toBe(false);
});

test("JSON, YAML, CI, non-TTY, and MCP do not print or consume the one display", async () => {
  const state = makeTestStateStore();
  for (const input of [
    { hostIo: "cli" as const, flags: { format: "json" } },
    { hostIo: "cli" as const, flags: { format: "yaml" } },
    {},
  ]) {
    const recorded = recordingRenderer({ isTTY: true });
    await Effect.runPromise(
      withUpgradeRuntime(maybePublishConfigUpgradeNotice(input), { state, renderer: recorded.renderer }),
    );
    expect(warned(recorded.transcript)).toBe(false);
  }

  const ci = recordingRenderer({ isTTY: true });
  await Effect.runPromise(
    withUpgradeRuntime(maybePublishConfigUpgradeNotice({ hostIo: "cli" }), {
      state,
      renderer: ci.renderer,
      env: { CI: "1" },
    }),
  );
  expect(warned(ci.transcript)).toBe(false);

  const quiet = recordingRenderer({ isTTY: false });
  await Effect.runPromise(
    withUpgradeRuntime(maybePublishConfigUpgradeNotice({ hostIo: "cli" }), {
      state,
      renderer: quiet.renderer,
      isTTY: false,
    }),
  );
  expect(warned(quiet.transcript)).toBe(false);

  const interactive = recordingRenderer({ isTTY: true });
  await Effect.runPromise(
    withUpgradeRuntime(maybePublishConfigUpgradeNotice({ hostIo: "cli" }), {
      state,
      renderer: interactive.renderer,
    }),
  );
  expect(warned(interactive.transcript)).toBe(true);
});

test("doctor reports pending upgrades as warnings with the apply command", async () => {
  const recorded = recordingRenderer({ isTTY: true });
  const result = await Effect.runPromise(
    withUpgradeRuntime(
      configUpgradeFindings((value) => value),
      {
        state: makeTestStateStore(),
        renderer: recorded.renderer,
      },
    ),
  );
  expect(result.checks).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        name: "config-upgrade",
        subject: FIXTURE_ID,
        status: "warn",
        solutions: [expect.objectContaining({ command: `lando app:config:upgrade ${FIXTURE_ID}` })],
      }),
    ]),
  );
});

test("a failed start does not mark the notice as shown", async () => {
  const state = makeTestStateStore();
  const failed = recordingRenderer({ isTTY: true });
  const outcome = await Effect.runPromise(
    withUpgradeRuntime(startSpec.run({ hostIo: "cli", flags: {} }).pipe(Effect.result), {
      state,
      renderer: failed.renderer,
      start: Effect.fail(new Error("start failed")),
    }),
  );
  expect(Result.isFailure(outcome)).toBe(true);
  expect(warned(failed.transcript)).toBe(false);

  const succeeded = recordingRenderer({ isTTY: true });
  await Effect.runPromise(
    withUpgradeRuntime(startSpec.run({ hostIo: "cli", flags: {} }), {
      state,
      renderer: succeeded.renderer,
      start: Effect.succeed(startedApp),
    }),
  );
  expect(warned(succeeded.transcript)).toBe(true);
});

test("startSpec.run publishes the notice after a successful start", async () => {
  const state = makeTestStateStore();
  const first = recordingRenderer({ isTTY: true });
  await Effect.runPromise(
    withUpgradeRuntime(startSpec.run({ hostIo: "cli", flags: {} }), {
      state,
      renderer: first.renderer,
      start: Effect.succeed(startedApp),
    }),
  );
  expect(warned(first.transcript)).toBe(true);

  const second = recordingRenderer({ isTTY: true });
  await Effect.runPromise(
    withUpgradeRuntime(startSpec.run({ hostIo: "cli", flags: {} }), {
      state,
      renderer: second.renderer,
      start: Effect.succeed(startedApp),
    }),
  );
  expect(warned(second.transcript)).toBe(false);
});

test("startSpec --web publishes the notice after a successful start", async () => {
  const state = makeTestStateStore();
  const recorded = recordingRenderer({ isTTY: true });
  const prepared = await startSpec.prepareExecution?.({
    input: { argv: [], flags: { web: true }, args: {}, hostIo: "cli" },
    context: {
      ...processInvocationContext(),
      cwd: root,
      io: createBufferedRendererIO({ isTTY: true }),
    },
    selections: DEFAULT_CLI_OUTPUT_SELECTION,
    makeRuntime: () => Layer.empty,
  });
  expect(prepared !== undefined && Result.isSuccess(prepared)).toBe(true);
  if (prepared === undefined || Result.isFailure(prepared) || prepared.success.operation === undefined) {
    throw new Error("expected --web prepareExecution to return an operation");
  }
  await Effect.runPromise(
    withUpgradeRuntime(prepared.success.operation, {
      state,
      renderer: recorded.renderer,
      start: Effect.succeed(startedApp),
    }),
  );
  expect(warned(recorded.transcript)).toBe(true);
});

test("MCP apply with an id is refused", async () => {
  const recorded = recordingRenderer({ isTTY: true });
  const outcome = await Effect.runPromise(
    withUpgradeRuntime(
      appConfigUpgradeSpec.run({ args: { id: FIXTURE_ID }, flags: {} }).pipe(Effect.result),
      {
        state: makeTestStateStore(),
        renderer: recorded.renderer,
      },
    ),
  );
  expect(Result.isFailure(outcome)).toBe(true);
  if (Result.isFailure(outcome)) expect(outcome.failure).toBeInstanceOf(ConfigUpgradeWriteDeniedError);
});

test("MCP lists app:config:upgrade without write flags", () => {
  const spec = loadedBuiltIns.find((entry) => entry.spec.id === "app:config:upgrade")?.spec;
  if (spec === undefined) throw new Error("missing app:config:upgrade spec");
  const tool = mcpRegistryFromBuiltIns([{ spec }]).commandEntries[0]?.spec;
  if (tool === undefined) throw new Error("missing MCP tool");
  expect(spec.mcpAllowed).toBe(true);
  expect(spec.flags?.["dry-run"]).toBeDefined();
  expect(deriveToolInputSchema(tool)).not.toHaveProperty(["properties", "flags", "properties", "dry-run"]);
  expect(deriveToolInputSchema(tool)).not.toHaveProperty(["properties", "flags", "properties", "local"]);
  expect(deriveToolInputSchema(tool)).not.toHaveProperty(["properties", "flags", "properties", "dismiss"]);
  expect(() => validateToolInput(tool, { flags: { dismiss: true } })).toThrow(McpToolInputError);
});

test(
  "source CLI lists an empty upgrade set, rejects unknown ids, and requires dismiss ids",
  async () => {
    const fixture = await makeFixture("config-upgrade");
    try {
      const listed = await runSource(fixture, ["app:config:upgrade", "--format=json"]);
      expect(listed.exitCode, `${listed.stderr}\n${listed.stdout}`).toBe(0);
      const envelope = lastEnvelope(listed.stdout);
      expect(envelope.ok).toBe(true);
      expect(envelope.result).toMatchObject({ upgrades: [] });

      const human = await runSource(fixture, ["app:config:upgrade"]);
      expect(human.exitCode, human.stderr).toBe(0);
      expect(human.stdout).toContain("No recommended Landofile upgrades.");

      const missing = await runSource(fixture, ["app:config:upgrade", "missing.upgrade", "--format=json"]);
      expect(missing.exitCode).toBe(1);
      expect(lastEnvelope(missing.stdout).error).toMatchObject({ _tag: "ConfigUpgradeNotFoundError" });

      const dismiss = await runSource(fixture, ["app:config:upgrade", "--dismiss"]);
      expect(dismiss.exitCode).toBe(2);
    } finally {
      await fixture.cleanup();
    }
  },
  sourceCliTestTimeout(4),
);
