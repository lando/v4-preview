import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RuntimeLayerFactory } from "@lando/engine/runtime/runtime-layer-factory";
import type { McpAppGenerationsSource } from "@lando/mcp/apps";
import { McpRuntimeConfig, McpService } from "@lando/mcp/service";
import { startStdioClient, testAppGenerations } from "@lando/mcp/testing";
import { AbsolutePath, COMMAND_WARNING_CODES, ProviderId } from "@lando/sdk/schema";
import {
  LandofileService,
  PrivilegeService,
  RuntimeProvider,
  RuntimeProviderRegistry,
} from "@lando/sdk/services";
import {
  makeTestPrivilegeService,
  makeTestRuntimeProvider,
  makeTestRuntimeProviderRegistry,
  planWithCapabilities,
} from "@lando/sdk/test";
import { holdExclusiveLandoUse } from "@lando/state-store/in-use-lock";
import { Context, Effect, Fiber, Layer, Schema } from "effect";
import { MCP_BUILT_IN_COMMAND_FACTS } from "../../src/cli/commands/meta/mcp-registry";
import { serviceLayer } from "../../src/mcp-command-executor";
import { resources } from "../../src/mcp-resources";
import { makeLandoRuntime } from "../../src/runtime/layer";
import { withEnvVar } from "../_support/temp-cwd.ts";

type Client = Effect.Success<ReturnType<typeof startStdioClient>>;
const secret = "mcp-resource-config-planted-secret";

const withResourceSession = async <A, E>(
  run: (client: Client, dataRoot: string) => Effect.Effect<A, E>,
  options: { readonly withApp?: boolean; readonly apps?: McpAppGenerationsSource } = {},
): Promise<A> => {
  const { withApp = true, apps } = options;
  const root = await mkdtemp(join(tmpdir(), "lando-mcp-resources-"));
  const dataRoot = join(root, "data");
  let mutations = 0;
  const rejectMutation = () =>
    Effect.sync(() => {
      mutations++;
    }).pipe(Effect.andThen(Effect.die(new Error("A resource attempted to mutate the host or provider."))));
  const baseProvider = makeTestRuntimeProvider();
  const provider = RuntimeProvider.of({
    ...baseProvider,
    apply: rejectMutation,
    restart: rejectMutation,
    bringDown: rejectMutation,
    setup: rejectMutation,
  });
  if (withApp)
    await Bun.write(
      join(root, ".lando.yml"),
      `name: resource-app\nprovider: ${provider.id}\nprimary: web\nservices:\n  web:\n    image: node:lts\n    home: false\n    endpoints: [ui=http:80]\n    environment:\n      API_TOKEN: ${secret}\n`,
    );
  try {
    const runtimeLayer = makeLandoRuntime({
      bootstrap: "app",
      cwd: root,
      logger: "silent",
      telemetry: false,
      config: {
        userConfRoot: AbsolutePath.make(join(root, "config")),
        userDataRoot: AbsolutePath.make(dataRoot),
        userCacheRoot: AbsolutePath.make(join(root, "cache")),
        defaultProvider: ProviderId.make(provider.id),
      },
      plugins: {
        policy: "bundled-only",
        layers: [
          Layer.succeed(RuntimeProvider, provider),
          Layer.succeed(
            RuntimeProviderRegistry,
            makeTestRuntimeProviderRegistry({
              list: Effect.succeed([ProviderId.make(provider.id)]),
              select: () => Effect.succeed(provider),
            }),
          ),
          Layer.succeed(
            PrivilegeService,
            PrivilegeService.of(makeTestPrivilegeService({ elevate: rejectMutation })),
          ),
        ],
      },
    });
    const observed = await withEnvVar("LANDO_PROVIDER", provider.id, () =>
      Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const runtime = yield* Layer.build(runtimeLayer);
            if (withApp) {
              yield* Effect.gen(function* () {
                const landofile = yield* (yield* LandofileService).discover;
                const plan = yield* planWithCapabilities(landofile, provider.capabilities);
                yield* baseProvider.apply(plan, { reconcile: true });
              }).pipe(Effect.provide(Layer.succeedContext(runtime)));
            }
            const retained = Context.add(
              runtime,
              RuntimeLayerFactory,
              RuntimeLayerFactory.of({ make: () => Layer.succeedContext(runtime) }),
            );
            const config = McpRuntimeConfig.of({
              builtInCommands: MCP_BUILT_IN_COMMAND_FACTS,
              cwd: process.cwd(),
              env: { ...process.env },
              commandEntries: [],
              defaultAllowlist: [],
              resources,
              apps: apps ?? testAppGenerations(Layer.succeedContext(retained)),
            });
            const host = serviceLayer.pipe(
              Layer.provide(Layer.succeedContext(retained)),
              Layer.provide(Layer.succeed(McpRuntimeConfig, config)),
            );
            const service = yield* McpService.pipe(Effect.provide(host));
            const client = yield* startStdioClient(service.serve({ transport: "stdio", cwd: root }));
            const result = yield* run(client, dataRoot);
            yield* client.close;
            yield* Fiber.join(client.fiber);
            return result;
          }),
        ),
      ),
    );
    expect(mutations).toBe(0);
    return observed;
  } finally {
    await rm(root, { recursive: true, force: true });
  }
};

test("lists core-owned resources with their registered schemas and JSON MIME types", async () => {
  const response = await withResourceSession((client) => client.request("resources/list"));
  expect(response).toMatchObject({
    result: {
      resources: [
        ...resources.map(({ uri, name, description }) => ({
          uri,
          name,
          description,
          mimeType: "application/json",
        })),
        expect.objectContaining({ uri: "lando://diagnostics", mimeType: "application/json" }),
      ],
    },
  });
});

test.each(resources.map((entry) => [entry.uri, entry] as const))(
  "reads production resource %s through its real result schema",
  async (uri, entry) => {
    const response = await withResourceSession((client) => client.request("resources/read", { uri }));
    const result = Schema.decodeUnknownSync(
      Schema.Struct({
        contents: Schema.Array(
          Schema.Struct({
            uri: Schema.String,
            mimeType: Schema.Literal("application/json"),
            text: Schema.String,
          }),
        ),
      }),
    )(response.result);
    expect(result.contents).toHaveLength(1);
    expect(result.contents[0]?.uri).toBe(uri);
    const payload: unknown = JSON.parse(result.contents[0]?.text ?? "null");
    expect(Schema.is(Schema.toEncoded(entry.resultSchema))(payload)).toBe(true);
    if (uri === "lando://app/config") {
      expect(payload).not.toHaveProperty("layerFiles");
      expect(payload).toMatchObject({
        app: "resource-app",
        landofile: {
          services: {
            web: {
              endpoints: [{ kind: "internal", name: "ui", protocol: "http", port: 80 }],
              environment: { API_TOKEN: "[redacted]" },
            },
          },
        },
      });
      expect(JSON.stringify(response)).not.toContain(secret);
    }
    if (uri === "lando://app/info") expect(payload).toMatchObject({ app: "resource-app" });
  },
);

test.each(resources.map(({ uri }) => uri).filter((uri) => uri !== "lando://warning-codes"))(
  "refuses to read %s during uninstall",
  async (uri) => {
    const response = await withResourceSession((client, dataRoot) =>
      Effect.scoped(
        holdExclusiveLandoUse(dataRoot).pipe(Effect.andThen(client.request("resources/read", { uri }))),
      ),
    );
    expect(response.error).toMatchObject({ code: -32603, data: { _tag: "LandoInUseError" } });
  },
);

test("reads the SDK warning catalog when app acquisition fails, even when a code matches a registered secret", async () => {
  let acquisitions = 0;
  const apps = Effect.succeed({
    acquire: () =>
      Effect.sync(() => acquisitions++).pipe(
        Effect.andThen(Effect.fail({ _tag: "FixtureGenerationError", message: "App generation failed." })),
      ),
  });
  const response = await withEnvVar("GUIDE_SECRET", "LANDO_DATABASE_CREDENTIALS_REJECTED", () =>
    withResourceSession((client) => client.request("resources/read", { uri: "lando://warning-codes" }), {
      withApp: false,
      apps,
    }),
  );
  expect(response.error).toBeUndefined();
  const { contents } = Schema.decodeUnknownSync(
    Schema.Struct({ contents: Schema.Tuple([Schema.Struct({ text: Schema.String })]) }),
  )(response.result);
  expect(JSON.parse(contents[0].text)).toEqual(COMMAND_WARNING_CODES);
  expect(acquisitions).toBe(1);
});

test.each(["lando://app/config", "lando://app/info"])(
  "missing-app resource %s preserves the app-resolution error tag",
  async (uri) => {
    const response = await withResourceSession((client) => client.request("resources/read", { uri }), {
      withApp: false,
    });
    const error = Schema.decodeUnknownSync(
      Schema.Struct({
        code: Schema.Literal(-32603),
        message: Schema.String,
        data: Schema.Struct({
          _tag: Schema.Literal("AppResolveError"),
          message: Schema.String,
          remediation: Schema.String,
        }),
      }),
    )(response.error);
    expect(error.message).toBe("Failed to resolve app (LandofileNotFoundError).");
    expect(error.data).toEqual({
      _tag: "AppResolveError",
      message: error.message,
      remediation:
        "Run the command from an app directory with a Landofile, or pass an explicit root to the app.",
    });
  },
);
