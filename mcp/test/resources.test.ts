import { expect, test } from "bun:test";
import { ConfigError, McpTransportError } from "@lando/sdk/errors";
import { JSON_SCHEMA_NAMES, getJsonSchema } from "@lando/sdk/schema";
import { Effect, Schema } from "effect";
import { serverLayer, startServer } from "./server";

const uris = ["lando://app/config", "lando://app/info", "lando://apps", "lando://doctor"] as const;
const secret = "resource-planted-secret";
const resources = uris.map((uri) => ({
  uri,
  name: uri,
  description: uri,
  resultSchema: Schema.Struct({ uri: Schema.String, value: Schema.String }),
  read: Effect.succeed({ uri, value: secret }),
}));
const layer = serverLayer({ resources }, [secret]);

test("lists resources and the public schema template", async () => {
  const observed = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const client = yield* startServer();
        return {
          list: yield* client.request("resources/list"),
          templates: yield* client.request("resources/templates/list"),
        };
      }),
    ).pipe(Effect.provide(layer)),
  );
  expect(observed.list).toMatchObject({
    result: {
      resources: [...uris, "lando://diagnostics"].map((uri) => ({ uri, mimeType: "application/json" })),
    },
  });
  expect(observed.templates).toMatchObject({
    result: { resourceTemplates: [{ uriTemplate: "lando://schemas/{name}", mimeType: "application/json" }] },
  });
});

test.each([...uris])("reads schema-encoded, bounded, secret-redacted resource %s", async (uri) => {
  const response = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const client = yield* startServer();
        return yield* client.request("resources/read", { uri });
      }),
    ).pipe(Effect.provide(layer)),
  );
  const result = Schema.decodeUnknownSync(
    Schema.Struct({
      contents: Schema.Array(
        Schema.Struct({ uri: Schema.String, mimeType: Schema.String, text: Schema.String }),
      ),
    }),
  )(response.result);
  expect(result.contents).toHaveLength(1);
  expect(result.contents[0]).toMatchObject({ uri, mimeType: "application/json" });
  expect(JSON.parse(result.contents[0]?.text ?? "null")).toEqual({ uri, value: "[redacted]" });
  expect(JSON.stringify(response)).not.toContain(secret);
});

test("schema resources read the public registry, complete names, and reject unknown names", async () => {
  const observed = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const client = yield* startServer();
        return {
          schema: yield* client.request("resources/read", { uri: "lando://schemas/CommandResultEnvelope" }),
          unknown: yield* client.request("resources/read", { uri: "lando://schemas/not-a-schema" }),
          complete: yield* client.request("completion/complete", {
            ref: { type: "ref/resource", uri: "lando://schemas/{name}" },
            argument: { name: "name", value: "CommandResult" },
          }),
        };
      }),
    ).pipe(Effect.provide(layer)),
  );
  const encoded = Schema.decodeUnknownSync(
    Schema.Struct({ contents: Schema.Array(Schema.Struct({ text: Schema.String })) }),
  )(observed.schema.result);
  expect(JSON.parse(encoded.contents[0]?.text ?? "null")).toEqual(getJsonSchema("CommandResultEnvelope"));
  expect(observed.unknown).toMatchObject({
    error: { code: -32602, message: "Unknown Lando JSON schema name." },
  });
  expect(observed.complete).toMatchObject({
    result: {
      completion: {
        values: JSON_SCHEMA_NAMES.filter((name) => name.startsWith("CommandResult")),
        hasMore: false,
      },
    },
  });
});

test("resource failures preserve redacted tagged error data", async () => {
  const response = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const client = yield* startServer();
        return yield* client.request("resources/read", { uri: "lando://doctor" });
      }),
    ).pipe(
      Effect.provide(
        serverLayer(
          {
            resources: [
              {
                uri: "lando://doctor",
                name: "Doctor",
                description: "Doctor",
                resultSchema: Schema.Unknown,
                read: Effect.fail(
                  new McpTransportError({ message: `Failure ${secret}`, remediation: `Retry ${secret}` }),
                ),
              },
            ],
          },
          [secret],
        ),
      ),
    ),
  );
  expect(response).toMatchObject({
    error: {
      code: -32603,
      message: "Failure [redacted]",
      data: { _tag: "McpTransportError", message: "Failure [redacted]", remediation: "Retry [redacted]" },
    },
  });
});

test("resource failures keep structured validation issues readable under secret-named keys", async () => {
  const response = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const client = yield* startServer();
        return yield* client.request("resources/read", { uri: "lando://app/config" });
      }),
    ).pipe(
      Effect.provide(
        serverLayer(
          {
            resources: [
              {
                uri: "lando://app/config",
                name: "Config",
                description: "Config",
                resultSchema: Schema.Unknown,
                read: Effect.fail(
                  new ConfigError({
                    message: "Invalid config file /app/config.yml: 1 validation issue.",
                    remediation: "Fix each listed value.",
                    issues: [
                      {
                        path: ["serviceDefaults", "environment", "API_TOKEN"],
                        message: `Expected a string, got ${secret}.`,
                        suggestion: "Quote the value.",
                      },
                    ],
                  }),
                ),
              },
            ],
          },
          [secret],
        ),
      ),
    ),
  );
  expect(response).toMatchObject({
    error: {
      data: {
        _tag: "ConfigError",
        issues: [
          {
            path: ["serviceDefaults", "environment", "API_TOKEN"],
            message: "Expected a string, got [redacted].",
            suggestion: "Quote the value.",
          },
        ],
      },
    },
  });
});

test("each resource read releases its request scope before returning", async () => {
  let finalized = 0;
  const observed = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const client = yield* startServer();
        yield* client.request("resources/read", { uri: "lando://app/config" });
        const first = finalized;
        yield* client.request("resources/read", { uri: "lando://app/config" });
        return { first, second: finalized };
      }),
    ).pipe(
      Effect.provide(
        serverLayer({
          resources: [
            {
              uri: "lando://app/config",
              name: "Config",
              description: "Config",
              resultSchema: Schema.Struct({ value: Schema.String }),
              read: Effect.acquireRelease(Effect.succeed({ value: "config" }), () =>
                Effect.sync(() => {
                  finalized++;
                }),
              ),
            },
          ],
        }),
      ),
    ),
  );
  expect(observed).toEqual({ first: 1, second: 2 });
  expect(finalized).toBe(2);
});

test("keeps a published default credential on a resource while masking a registered secret", async () => {
  // Given: an info-shaped resource with the public default password and a registered private value.
  const privateValue = "resource-private-value";
  const payload = {
    creds: { user: "lando", password: "lando", database: "app" },
    note: privateValue,
  };
  const response = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const client = yield* startServer();
        return yield* client.request("resources/read", { uri: "lando://app/info" });
      }),
    ).pipe(
      Effect.provide(
        serverLayer(
          {
            resources: [
              {
                uri: "lando://app/info",
                name: "App information",
                description: "App information",
                resultSchema: Schema.Unknown,
                read: Effect.succeed(payload),
              },
            ],
          },
          [privateValue],
        ),
      ),
    ),
  );
  const result = Schema.decodeUnknownSync(
    Schema.Struct({ contents: Schema.Array(Schema.Struct({ text: Schema.String })) }),
  )(response.result);
  // Then: the published default stays readable and the registered bytes do not.
  expect(JSON.parse(result.contents[0]?.text ?? "null")).toEqual({
    creds: { user: "lando", password: "lando", database: "app" },
    note: "[redacted]",
  });
  expect(JSON.stringify(response)).not.toContain(privateValue);
});
