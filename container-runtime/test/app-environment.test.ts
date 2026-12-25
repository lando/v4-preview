import { expect, test } from "bun:test";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import { AbsolutePath, AppId, type AppPlan, appIdentityKey } from "@lando/sdk/schema";
import { makeAppPlanFixture } from "@lando/sdk/test";
import { Effect, Redacted } from "effect";
import { readAppEnvironment } from "../src/app-environment.ts";
import type { EngineHttpApi } from "../src/engine-api.ts";
import { APP_LABEL, SERVICE_LABEL } from "../src/labels.ts";
import { containerOwnershipLabels } from "../src/native-ownership.ts";

const ctx = { providerId: "test", remediation: "Run doctor.", env: {} };
const app = AppId.make("secret-readback");
const labels = { [APP_LABEL]: app, [SERVICE_LABEL]: "web" };
const names = { web: ["API_VALUE", "SECOND"] };

test("reads only requested names from requested services, without requiring secret labels", async () => {
  const requests: string[] = [];
  const api: EngineHttpApi = {
    request: (request) => {
      requests.push(`${request.method} ${request.path}`);
      return Effect.succeed({
        status: 200,
        body: JSON.stringify(
          request.path.startsWith("/containers/json?")
            ? [
                { Id: "requested-only", Labels: labels },
                { Id: "ordinary", Labels: { [APP_LABEL]: app, [SERVICE_LABEL]: "other" } },
              ]
            : {
                Config: {
                  Env: [
                    "API_VALUE=a=b=c",
                    "SECOND=second-private",
                    "VISIBLE=visible",
                    "LANDO_HOST_PROXY_TOKEN=bearer-private",
                    "LANDO_HOST_PROXY_SESSION=session-private",
                  ],
                },
              },
        ),
      });
    },
  };
  const values = await Effect.runPromise(readAppEnvironment({ app }, names, { api, ctx }));
  expect(values.every(({ value }) => Redacted.isRedacted(value))).toBe(true);
  expect(values.map(({ value }) => Redacted.value(value))).toEqual(["a=b=c", "second-private"]);
  expect(requests).toHaveLength(2);
  expect(requests.every((request) => request.startsWith("GET "))).toBe(true);
  expect(requests.join(" ")).not.toContain("ordinary/json");
});

test("a removed container contributes no values", async () => {
  const api: EngineHttpApi = {
    request: (request) =>
      Effect.succeed(
        request.path.startsWith("/containers/json?")
          ? { status: 200, body: JSON.stringify([{ Id: "gone", Labels: labels }]) }
          : { status: 404, body: "not found" },
      ),
  };
  expect(await Effect.runPromise(readAppEnvironment({ app }, names, { api, ctx }))).toEqual([]);
});

test.each([
  [null, []],
  [["API_VALUE", "SECOND=", "SECOND=kept-private"], ["kept-private"]],
])("a null environment or entries without a value contribute nothing (%#)", async (env, expected) => {
  const api: EngineHttpApi = {
    request: (request) =>
      Effect.succeed({
        status: 200,
        body: JSON.stringify(
          request.path.startsWith("/containers/json?")
            ? [{ Id: `nullable-${JSON.stringify(env)}`, Labels: labels }]
            : { Config: { Env: env } },
        ),
      }),
  };
  const values = await Effect.runPromise(readAppEnvironment({ app }, names, { api, ctx }));
  expect(values.map(({ value }) => Redacted.value(value))).toEqual(expected);
});

test("an app without containers contributes no values", async () => {
  const api: EngineHttpApi = { request: () => Effect.succeed({ status: 200, body: "[]" }) };
  expect(await Effect.runPromise(readAppEnvironment({ app }, names, { api, ctx }))).toEqual([]);
});

test("ignores containers with omitted or null labels when reading a matching service", async () => {
  // Given: unlabeled containers alongside a requested service.
  const requests: string[] = [];
  const api: EngineHttpApi = {
    request: (request) => {
      requests.push(request.path);
      return Effect.succeed({
        status: 200,
        body: JSON.stringify(
          request.path.startsWith("/containers/json?")
            ? [
                { Id: "omitted-labels" },
                { Id: "null-labels", Labels: null },
                { Id: "labeled-service", Labels: labels },
              ]
            : { Config: { Env: ["API_VALUE=matched"] } },
        ),
      });
    },
  };

  // When: reading the requested service environment.
  const values = await Effect.runPromise(readAppEnvironment({ app }, names, { api, ctx }));

  // Then: only the labeled service is inspected and contributes values.
  expect(values.map(({ value }) => Redacted.value(value))).toEqual(["matched"]);
  expect(requests.filter((path) => !path.startsWith("/containers/json?"))).toEqual([
    "/containers/labeled-service/json",
  ]);
});

test.each([
  "invalid-json-private-canary",
  JSON.stringify({ Config: { Env: [123, "PRIVATE=private-canary"] } }),
])("malformed inspect responses fail without retaining bodies (%#)", async (body) => {
  const api: EngineHttpApi = {
    request: (request) =>
      Effect.succeed({
        status: 200,
        body: request.path.startsWith("/containers/json?")
          ? JSON.stringify([{ Id: "marked", Labels: labels }])
          : body,
      }),
  };
  const result = await Effect.runPromise(Effect.result(readAppEnvironment({ app }, names, { api, ctx })));
  expect(result).toMatchObject({
    _tag: "Failure",
    failure: { _tag: "ProviderInternalError", operation: "readAppEnvironment" },
  });
  expect(JSON.stringify(result)).not.toContain("private-canary");
});

test("permission failure never includes the engine response body", async () => {
  const api: EngineHttpApi = {
    request: () => Effect.succeed({ status: 403, body: "private-response-canary" }),
  };
  const result = await Effect.runPromise(Effect.result(readAppEnvironment({ app }, names, { api, ctx })));
  expect(result).toMatchObject({ _tag: "Failure", failure: { _tag: "ProviderUnavailableError" } });
  expect(JSON.stringify(result)).not.toContain("private-response-canary");
});

test("lists every call, caches immutable Ids across callers and requested names, and prunes removed Ids", async () => {
  const requests: string[] = [];
  let ids = ["cache-first"];
  const api: EngineHttpApi = {
    request: (request) =>
      Effect.sync(() => {
        requests.push(request.path);
        return {
          status: 200,
          body: JSON.stringify(
            request.path.startsWith("/containers/json?")
              ? ids.map((Id) => ({ Id, Labels: labels }))
              : { Config: { Env: ["API_VALUE=first", "SECOND=second"] } },
          ),
        };
      }),
  };
  const read = (requested = names) => Effect.runPromise(readAppEnvironment({ app }, requested, { api, ctx }));
  await read();
  const second = await read({ web: ["SECOND"] });
  expect(second.map(({ value }) => Redacted.value(value))).toEqual(["second"]);
  expect(requests.filter((path) => !path.startsWith("/containers/json?"))).toHaveLength(1);
  ids = ["cache-next"];
  await read();
  ids = ["cache-first"];
  await read();
  expect(requests.filter((path) => path.startsWith("/containers/json?"))).toHaveLength(4);
  expect(requests.filter((path) => !path.startsWith("/containers/json?"))).toEqual([
    "/containers/cache-first/json",
    "/containers/cache-next/json",
    "/containers/cache-first/json",
  ]);
});

test("a read that requests no names makes no engine request and drops the app's cached environments", async () => {
  const requests: string[] = [];
  const api: EngineHttpApi = {
    request: (request) =>
      Effect.sync(() => {
        requests.push(request.path);
        return {
          status: 200,
          body: JSON.stringify(
            request.path.startsWith("/containers/json?")
              ? [{ Id: "cache-dropped", Labels: labels }]
              : { Config: { Env: ["API_VALUE=first"] } },
          ),
        };
      }),
  };
  const read = (requested: Readonly<Record<string, ReadonlyArray<string>>>) =>
    Effect.runPromise(readAppEnvironment({ app }, requested, { api, ctx }));
  await read(names);
  requests.length = 0;

  expect(await read({ web: [], other: [] })).toEqual([]);
  expect(requests).toEqual([]);

  await read(names);
  expect(requests.filter((path) => !path.startsWith("/containers/json?"))).toEqual([
    "/containers/cache-dropped/json",
  ]);
});

test("transport failures discard their cause and response data", async () => {
  const api: EngineHttpApi = {
    request: () =>
      Effect.fail(
        new ProviderUnavailableError({
          providerId: "test",
          operation: "request",
          message: "transport-private-canary",
          remediation: "Install or start the `test` provider and confirm it can perform `request`.",
        }),
      ),
  };
  const result = await Effect.runPromise(Effect.result(readAppEnvironment({ app }, names, { api, ctx })));
  expect(result).toMatchObject({ _tag: "Failure", failure: { _tag: "ProviderUnavailableError" } });
  expect(JSON.stringify(result)).not.toContain("transport-private-canary");
});

test("a planned read matches containers by the owner root their labels were written with", async () => {
  // Given a plan whose location differs from its canonical owner root, and its labelled container.
  const appRoot = AbsolutePath.make("/private/apps/secret-readback");
  const plan: AppPlan = makeAppPlanFixture({
    id: app,
    name: app,
    slug: app,
    root: AbsolutePath.make("/apps/secret-readback"),
    identity: { appRoot, ownerKey: appIdentityKey("owner", appRoot) },
    services: {},
  });
  const api: EngineHttpApi = {
    request: (request) =>
      Effect.succeed({
        status: 200,
        body: JSON.stringify(
          request.path.startsWith("/containers/json?")
            ? [{ Id: "owned", Labels: containerOwnershipLabels(plan, "web") }]
            : { Config: { Env: ["API_VALUE=owned-private"] } },
        ),
      }),
  };

  // When the plan's app environment is read.
  const values = await Effect.runPromise(readAppEnvironment({ app, plan }, names, { api, ctx }));

  // Then that container's requested value is returned.
  expect(values.map(({ value }) => Redacted.value(value))).toEqual(["owned-private"]);
});

/** One container by id; every other request is a test failure. */
const oneContainer = (config: unknown, status = 200) => {
  const requests: string[] = [];
  const api: EngineHttpApi = {
    request: (request) =>
      Effect.sync(() => {
        requests.push(`${request.method} ${request.path}`);
        return { status, body: JSON.stringify({ Config: config }) };
      }),
  };
  const read = () => readAppEnvironment({ app, containerId: "cid-left" }, {}, { api, ctx });
  return { requests, read };
};

test("a container read returns the secrets that container carries, in one engine request", async () => {
  const { requests, read } = oneContainer({
    Labels: { ...labels, "dev.lando.redacted-env": '["LINK","SALUTE","GONE"]' },
    Env: [
      "SALUTE=reference-private",
      "LINK=postgres://app:reference-private@db/app",
      "API_TOKEN=literal-private",
      "HTTP_PROXY=http://proxy-user:proxy-private@proxy.test:3128",
      "LANDO_HOST_PROXY_SESSION=session-private",
      "NODE_ENV=production",
    ],
  });

  const values = await Effect.runPromise(read());

  expect(values.every(({ value }) => Redacted.isRedacted(value))).toBe(true);
  expect(values.map(({ value }) => Redacted.value(value)).sort()).toEqual([
    "literal-private",
    "postgres://app:reference-private@db/app",
    "proxy-private",
    "proxy-user",
    "reference-private",
    "session-private",
  ]);
  expect(requests).toEqual(["GET /containers/cid-left/json"]);
});

test("a container read of a removed container, or one with no labels, contributes what is there", async () => {
  expect(await Effect.runPromise(oneContainer({}, 404).read())).toEqual([]);
  const unlabelled = await Effect.runPromise(
    oneContainer({ Labels: null, Env: ["API_TOKEN=literal-private", "NODE_ENV=production"] }).read(),
  );
  expect(unlabelled.map(({ value }) => Redacted.value(value))).toEqual(["literal-private"]);
});

test.each([
  { config: { Labels: labels, Env: ["OK=1"] }, status: 500, tag: "ProviderUnavailableError" },
  { config: { Labels: labels }, status: 200, tag: "ProviderInternalError" },
  {
    config: { Labels: { "dev.lando.redacted-env": "SALUTE" }, Env: ["SALUTE=private-canary"] },
    status: 200,
    tag: "ProviderInternalError",
  },
])("a container read that cannot prove the environment fails (%#)", async ({ config, status, tag }) => {
  const result = await Effect.runPromise(Effect.result(oneContainer(config, status).read()));
  expect(result).toMatchObject({ _tag: "Failure", failure: { _tag: tag, operation: "readAppEnvironment" } });
  expect(JSON.stringify(result)).not.toContain("private-canary");
});
