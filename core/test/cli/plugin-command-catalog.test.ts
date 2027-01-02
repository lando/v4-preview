import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  GraphCommandCandidate,
  PluginContributionGraphShape,
} from "@lando/engine/plugins/contribution-graph";
import { LandoRuntimeBootstrapError } from "@lando/sdk/errors";
import type { ExecutableCommandSpec } from "@lando/sdk/plugins";
import { Context, Effect, Schema } from "effect";
import { suggestCommandForSuffix } from "../../src/cli/built-in-command-registry";
import { createPluginCommandCatalog } from "../../src/cli/plugin-command-catalog";
import { processInvocationContext } from "../../src/runtime/invocation-context";
import { withEnvVar } from "../_support/temp-cwd";

const spec = (id: string): ExecutableCommandSpec => ({
  id,
  namespace: id.split(":")[0] ?? "fixture",
  summary: `Run ${id}.`,
  bootstrap: "plugins",
  resultSchema: Schema.Void,
  run: () => Effect.void,
});
const candidate = (id: string, load = async () => spec(id)): GraphCommandCandidate => ({
  id,
  descriptor: { id, summary: `Run ${id}.` },
  load,
  pluginName: "@example/catalog",
  source: "explicit",
});
const graph = (commands: readonly GraphCommandCandidate[]): PluginContributionGraphShape => ({
  commands,
  plugins: [],
  globalPlugins: [],
  certificateAuthorities: [],
  hostContext: Context.empty(),
});

test("catalog excludes built-in canonical and alias winners before loading", async () => {
  // Given
  let shadowLoads = 0;
  const commands = ["app:start", "agent:skills:install"].map((id) =>
    candidate(id, async () => {
      shadowLoads += 1;
      return spec(id);
    }),
  );
  const catalog = createPluginCommandCatalog({
    acquireGraph: () => Effect.succeed(graph([...commands, candidate("fixture:inspect")])),
  });
  // When
  const listing = await catalog.list();
  // Then
  expect(listing.rows.map((row) => row.id)).toEqual(["fixture:inspect"]);
  expect(await catalog.resolve("app:start")).toBeUndefined();
  expect(await catalog.resolve("agent:skills:install")).toBeUndefined();
  expect(await catalog.topic("agent")).toBeUndefined();
  expect(await catalog.remediation("skills:install")).toBeUndefined();
  expect(shadowLoads).toBe(0);
});

test("suffix suggestions deduplicate canonical destinations", () => {
  // Given / When / Then
  expect(suggestCommandForSuffix("inspect", ["fixture:inspect", "fixture:inspect"])).toBe("fixture:inspect");
  expect(suggestCommandForSuffix("start", ["app:start"])).toBe("app:start");
});

test("catalog acquires once, matches ids without loading, and loads only a selected namespace", async () => {
  let acquisitions = 0;
  const loaded: string[] = [];
  const commands = ["z:run", "fixture:second", "fixture:first"].map((id) =>
    candidate(id, async () => {
      loaded.push(id);
      return spec(id);
    }),
  );
  const catalog = createPluginCommandCatalog({
    acquireGraph: () =>
      Effect.sync(() => {
        acquisitions += 1;
        return graph(commands);
      }),
  });
  expect(await catalog.remediation("first")).toContain("lando fixture:first");
  expect(await catalog.topic("fixture")).toBeDefined();
  expect(loaded).toEqual([]);
  const listing = await catalog.list("fixture");
  expect(listing.rows.map((row) => row.id)).toEqual(["fixture:second", "fixture:first"]);
  expect(loaded).toEqual([]);
  await catalog.resolve("fixture:first");
  expect(loaded).toEqual(["fixture:first"]);
  expect(acquisitions).toBe(1);
});

test("catalog isolates loader rejection without hiding healthy commands", async () => {
  const catalog = createPluginCommandCatalog({
    acquireGraph: () =>
      Effect.succeed(
        graph([
          candidate("fixture:broken", () => Promise.reject(new Error("rejected"))),
          candidate("fixture:healthy"),
        ]),
      ),
  });
  const listing = await catalog.list();
  expect(listing.metadata).toEqual({ status: "available", implementation: "discovered", diagnostics: [] });
  const broken = await catalog.resolve("fixture:broken");
  expect(broken).toMatchObject({
    id: "fixture:broken",
    summary: "Run fixture:broken.",
    loadError: { _tag: "PluginLoadError" },
  });
  expect(await catalog.resolve("fixture:healthy")).toMatchObject({ spec: { id: "fixture:healthy" } });
});

test.each([
  { summary: "" },
  { run: undefined },
  { flags: { bad: { type: "string", multiple: "yes" } } },
  { args: { bad: { type: "number" } } },
])("catalog isolates malformed metadata %j", async (invalid) => {
  const catalog = createPluginCommandCatalog({
    acquireGraph: () =>
      Effect.succeed(
        graph([candidate("fixture:invalid", async () => Object.assign(spec("fixture:invalid"), invalid))]),
      ),
  });
  expect(await catalog.resolve("fixture:invalid")).toMatchObject({
    loadError: { _tag: "PluginDescriptorMismatchError" },
  });
});

test("graph failure becomes bounded redacted discovery metadata", async () => {
  const secret = "catalog-secret-value-123456789";
  await withEnvVar("LANDO_TEST_API_TOKEN", secret, async () => {
    const catalog = createPluginCommandCatalog({
      acquireGraph: () =>
        Effect.fail(
          new LandoRuntimeBootstrapError({
            stage: "plugins",
            message: `Discovery ${secret} ${"x".repeat(3000)}`,
            remediation: `Repair ${secret}`,
          }),
        ),
    });
    const listing = await catalog.list();
    expect(listing.rows).toEqual([]);
    expect(listing.metadata.status).toBe("unavailable");
    expect(JSON.stringify(listing.metadata)).not.toContain(secret);
    if (listing.metadata.status === "unavailable")
      expect(listing.metadata.message.length).toBeLessThanOrEqual(2048);
  });
});

test("row diagnostics use the redaction service before projection", async () => {
  const secret = "row-secret-value-123456789";
  await withEnvVar("LANDO_TEST_API_TOKEN", secret, async () => {
    const catalog = createPluginCommandCatalog({
      acquireGraph: () =>
        Effect.succeed(
          graph([
            {
              ...candidate("fixture:bad"),
              pluginName: secret,
              load: () => Promise.reject(new Error(secret)),
            },
          ]),
        ),
    });
    const row = await catalog.resolve("fixture:bad");
    expect(row).toMatchObject({ loadError: { _tag: "PluginLoadError" } });
    expect(
      JSON.stringify(row !== undefined && !("unavailable" in row) ? row.loadError : undefined),
    ).not.toContain(secret);
  });
});

test("cancellation interrupts loader work rather than marking metadata unavailable", async () => {
  const controller = new AbortController();
  const catalog = createPluginCommandCatalog({
    signal: controller.signal,
    acquireGraph: () =>
      Effect.succeed(
        graph([
          candidate("fixture:pending", () => {
            controller.abort();
            return new Promise<ExecutableCommandSpec>(() => undefined);
          }),
        ]),
      ),
  });
  await expect(catalog.resolve("fixture:pending")).rejects.toBeDefined();
});

test("suffix ambiguity includes built-ins and plugins without loading modules", async () => {
  const catalog = createPluginCommandCatalog({
    acquireGraph: () =>
      Effect.succeed(
        graph([candidate("fixture:export"), candidate("other:export"), candidate("fixture:start")]),
      ),
  });
  expect(await catalog.remediation("export")).toBeUndefined();
  expect(await catalog.remediation("start")).toBeUndefined();
  expect(await catalog.remediation("fixture:exprt")).toContain("lando help fixture");
});

test("plugin contributions cannot turn a core namespace into a plugin topic", async () => {
  const catalog = createPluginCommandCatalog({
    acquireGraph: () => Effect.succeed(graph([candidate("meta:example")])),
  });
  expect(await catalog.topic("meta")).toBeUndefined();
  expect(await catalog.remediation("meta")).toBe("Run `lando help meta` to list commands.");
});

test("unavailable discovery is explained by colon resolution and unknown-command remediation", async () => {
  const catalog = createPluginCommandCatalog({
    acquireGraph: () =>
      Effect.fail(
        new LandoRuntimeBootstrapError({
          stage: "plugins",
          message: "Discovery broke.",
          remediation: "Fix it.",
        }),
      ),
  });
  expect(await catalog.resolve("fixture:first")).toEqual({
    unavailable: { _tag: "LandoRuntimeBootstrapError", message: "Discovery broke.", remediation: "Fix it." },
  });
  expect(await catalog.remediation("snapshot")).toBeUndefined();
  expect(await catalog.unknownCommandGuidance(["snapshot"])).toEqual({
    remediation:
      "Run `lando help --all` to list commands. Plugin commands could not be listed: Discovery broke. Fix it.",
  });
  expect(await catalog.unknownCommandGuidance(["app"])).toEqual({
    topic: true,
    remediation:
      "Run `lando help app` to list commands. Plugin commands could not be listed: Discovery broke. Fix it.",
  });
  // Failed discovery cannot claim a typo of a built-in, only tokens no other command is close to.
  expect(await catalog.hasLocalGuidance(["app:strat"])).toBe(true);
  expect(await catalog.hasLocalGuidance(["fixture:first"])).toBe(false);
  // Failed discovery still names the built-in a typo was close to.
  expect(await catalog.unknownCommandGuidance(["strat"])).toEqual({
    suggestions: ["start"],
    remediation: "Did you mean `lando start`? Plugin commands could not be listed: Discovery broke. Fix it.",
  });
});

test.each([
  { LANDO_USER_DATA_ROOT: undefined, LANDO_CONFIG__USER_DATA_ROOT: "42" },
  { LANDO_USER_DATA_ROOT: "/caller-root", LANDO_CONFIG__USER_DATA_ROOT: "/different-root" },
])("refuses plugin discovery when the data root is invalid or conflicted: %j", async (override) => {
  const context = processInvocationContext();
  const catalog = createPluginCommandCatalog({
    context: { ...context, env: { ...context.env, ...override } },
  });
  expect(await catalog.list()).toMatchObject({
    rows: [],
    metadata: { status: "unavailable", _tag: "ConfigError" },
  });
  expect(await catalog.resolve("fixture:first")).toMatchObject({ unavailable: { _tag: "ConfigError" } });
  expect(await catalog.hasLocalGuidance(["app:strat"])).toBe(true);
});

test("refuses plugin discovery when an unreadable config could set plugin directories", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-plugin-catalog-"));
  try {
    await writeFile(join(root, "config.yml"), "userDataRoot: [\n");
    const catalog = createPluginCommandCatalog({
      context: { ...processInvocationContext(), env: { LANDO_USER_CONF_ROOT: root } },
    });
    expect(await catalog.list()).toMatchObject({
      rows: [],
      metadata: { status: "unavailable", _tag: "ConfigError" },
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
