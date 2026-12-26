import { expect, test } from "bun:test";
import { runTooling } from "@lando/engine/operations/tooling";
import { withProjectEvents } from "@lando/engine/planner/effective-events";
import { attachEffectiveTooling } from "@lando/engine/planner/effective-tooling";
import * as LandoEventService from "@lando/engine/services/event-service";
import * as BunProcessRunner from "@lando/engine/services/process-runner";
import { makeConfigTranslators } from "@lando/lando3";
import { normalizeToolingTask } from "@lando/landofile/tooling-normalize";
import { RedactionService, makeRedactionService } from "@lando/redaction/service";
import {
  AbsolutePath,
  AppId,
  type AppPlan,
  ConfigTranslateDocumentSetInput,
  ConfigTranslateSourceId,
  GlobalConfig,
  LandofileShape,
  ProviderId,
  ServiceName,
} from "@lando/sdk/schema";
import {
  AppPlanner,
  type CommandSpec,
  ConfigService,
  type ExecTarget,
  LandofileService,
  RuntimeProviderRegistry,
  ToolingEngine,
} from "@lando/sdk/services";
import { TestRuntimeProvider, makeAppPlanFixture, makeTestRuntimeProviderRegistry } from "@lando/sdk/test";
import { serviceTypeFacts } from "@lando/service-lando";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { DateTime, Effect, Layer, Result, Schema, Stream } from "effect";
import { loadLando3TranslatorPorts } from "../../src/recipes/lando3-ports.ts";
import { ownerOnlyFileAccess } from "../_support/private-file-access.ts";
import { currentTestPlan, environmentResolverLayer, literalLandofile } from "../_support/value-contracts.ts";

/**
 * A converted Lando 3 app runs its tooling brackets through the real Lando 4
 * event runtime: pre before body, post only after a clean body, and a failing
 * step in either bracket is fatal.
 */
const LANDO3_APP = [
  "name: brackets",
  "services:",
  "  appserver: {type: 'php:8.3'}",
  "  node: {type: 'node:22'}",
  "tooling:",
  "  build:",
  "    service: node",
  "    cmd: [echo body-one, echo body-two]",
  "events:",
  "  pre-build:",
  "    - echo before",
  "  post-build:",
  "    - appserver: echo after",
  "    - echo tail",
].join("\n");

const convert = async (text: string): Promise<LandofileShape> => {
  const load = makeConfigTranslators(await loadLando3TranslatorPorts(serviceTypeFacts, undefined, {})).get(
    "lando3",
  );
  if (load === undefined) throw new Error("lando3 translator is not bundled");
  const translator = await load();
  const input = Schema.decodeUnknownSync(ConfigTranslateDocumentSetInput)({
    _tag: "landofile-document-set",
    documents: [
      {
        sourceId: ConfigTranslateSourceId.make(".lando.yml"),
        layerId: "canonical",
        path: ".lando.yml",
        mediaType: "application/yaml",
        contentDigest: `sha256:${new Bun.CryptoHasher("sha256").update(text).digest("hex")}`,
        bytes: Buffer.from(text).toString("base64"),
      },
    ],
    mode: "full",
    selectedSourceIds: [".lando.yml"],
    currentLowerV4Fragments: [],
    writableLayerIds: ["base", "dist", "upstream", "canonical", "local", "user"],
  });
  const result = await Effect.runPromise(translator.translate(input));
  expect(result.diagnostics.filter(({ kind }) => kind === "unsupported")).toEqual([]);
  return Schema.decodeUnknownSync(LandofileShape)(result.outputs[0]?.fragment);
};

const metadata = {
  resolvedAt: DateTime.makeUnsafe("2026-09-22T00:00:00Z"),
  source: "lando3-tooling-events-runtime.test",
  runtime: 4 as const,
};
const service = (name: string) => ({
  name: ServiceName.make(name),
  type: "compose",
  provider: ProviderId.make("test"),
  environment: {},
  processUser: { source: "image" as const },
  mounts: [],
  endpoints: [],
  routes: [],
  dependsOn: [],
  hostAliases: [],
  metadata,
  extensions: {},
});

const run = (landofile: LandofileShape, failOn?: string) => {
  const executed: string[] = [];
  const record = (command: ReadonlyArray<string>, service: string) => {
    const label = `${service}: ${command[2]?.replace(/ "[$]@"$/u, "") ?? command.join(" ")}`;
    executed.push(label);
    return label === failOn ? 7 : 0;
  };
  const basePlan: AppPlan = makeAppPlanFixture({
    id: AppId.make("brackets"),
    name: "brackets",
    slug: "brackets",
    root: AbsolutePath.make(process.cwd()),
    primaryService: ServiceName.make("appserver"),
    services: {
      [ServiceName.make("appserver")]: service("appserver"),
      [ServiceName.make("node")]: service("node"),
    },
  });
  const plan = attachEffectiveTooling(
    withProjectEvents(basePlan, landofile.events ?? {}),
    landofile.tooling ?? {},
  );
  const provider = {
    ...TestRuntimeProvider,
    execStream: (target: ExecTarget, spec: CommandSpec) =>
      Stream.fromEffect(Effect.sync(() => ({ exitCode: record(spec.command, String(target.service)) }))),
  };
  const config = Schema.decodeUnknownSync(GlobalConfig)({});
  const layer = Layer.mergeAll(
    BunProcessRunner.layer,
    LandoEventService.layer,
    Layer.succeed(RedactionService, makeRedactionService()),
    Layer.succeed(PrivateFileAccessService, PrivateFileAccessService.of(ownerOnlyFileAccess)),
    Layer.succeed(
      ToolingEngine,
      ToolingEngine.of({
        id: "recording",
        run: (invocation) =>
          Effect.sync(() => {
            const exitCode = record(invocation.commands[0] ?? [], String(invocation.service));
            return {
              tool: invocation.tool,
              service: String(invocation.service),
              exitCode,
              stdout: "",
              stderr: "",
            };
          }),
      }),
    ),
    environmentResolverLayer(),
    Layer.succeed(
      LandofileService,
      LandofileService.of({ discover: Effect.succeed(literalLandofile(landofile, plan.root)) }),
    ),
    Layer.succeed(AppPlanner, AppPlanner.of({ plan: () => Effect.succeed(currentTestPlan(plan)) })),
    Layer.succeed(
      ConfigService,
      ConfigService.of({ load: Effect.succeed(config), get: (key) => Effect.succeed(config[key]) }),
    ),
    Layer.succeed(
      RuntimeProviderRegistry,
      makeTestRuntimeProviderRegistry({
        list: Effect.succeed([ProviderId.make("test")]),
        select: () => Effect.succeed(provider),
      }),
    ),
  );
  return Effect.runPromise(runTooling({ name: "build" }).pipe(Effect.provide(layer), Effect.result)).then(
    (result) => ({ result, executed }),
  );
};

test("runs converted brackets around the body in Lando 3 order and services", async () => {
  // Given
  const landofile = await convert(LANDO3_APP);
  // When
  const { result, executed } = await run(landofile);
  // Then
  expect(result._tag).toBe("Success");
  expect(executed).toEqual([
    "node: echo before",
    "node: echo body-one",
    "node: echo body-two",
    "appserver: echo after",
    "node: echo tail",
  ]);
});

test("stops before the body when a converted pre step fails", async () => {
  // Given
  const landofile = await convert(LANDO3_APP);
  // When
  const { result, executed } = await run(landofile, "node: echo before");
  // Then
  expect(result._tag).toBe("Failure");
  expect(executed).toEqual(["node: echo before"]);
});

test("skips the post bracket when the converted body fails", async () => {
  // Given
  const landofile = await convert(LANDO3_APP);
  // When
  const { result, executed } = await run(landofile, "node: echo body-one");
  // Then
  expect(result).toMatchObject({ _tag: "Success", success: { exitCode: 7 } });
  expect(executed).toEqual(["node: echo before", "node: echo body-one"]);
});

test("fails the run and skips the tail when a converted post step fails", async () => {
  // Given
  const landofile = await convert(LANDO3_APP);
  // When
  const { result, executed } = await run(landofile, "appserver: echo after");
  // Then
  expect(result._tag).toBe("Failure");
  expect(executed).toEqual([
    "node: echo before",
    "node: echo body-one",
    "node: echo body-two",
    "appserver: echo after",
  ]);
});

test("a converted question on a count of tokens keeps answers that are no number, and loads", async () => {
  // Given
  const question = (rest: string) => `        interactive: {message: How long?, ${rest}}`;
  const landofile = await convert(
    [
      "name: ask",
      "services:",
      "  node: {type: 'node:22'}",
      "tooling:",
      "  ask:",
      "    service: node",
      "    cmd: ask",
      "    options:",
      "      max-tokens:",
      question("type: input, default: unlimited"),
      "      output-tokens:",
      question("type: list, default: all, choices: [all, few]"),
    ].join("\n"),
  );
  const task = landofile.tooling?.ask;
  if (task === undefined) throw new Error("expected the ask task");
  // When
  const loaded = Result.getOrThrow(normalizeToolingTask("ask", task, { path: ".lando.yml" }));
  // Then
  expect(loaded.input.flags).toMatchObject([
    { name: "max-tokens", sensitive: false, default: "unlimited" },
    { name: "output-tokens", sensitive: false, default: "all", choices: ["all", "few"] },
  ]);
});
