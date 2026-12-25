import { expect, test } from "bun:test";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import {
  AbsolutePath,
  AppId,
  type AppPlan,
  LANDO_DATA_ROOT_LABEL,
  type ServicePlan,
  appIdentityKey,
} from "@lando/sdk/schema";
import type { ContainerSecrets, ContainerSecretsRequest } from "@lando/sdk/services";
import { makeAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { Effect, Redacted } from "effect";
import { readContainerSecrets } from "../src/container-secrets.ts";
import type { EngineHttpApi } from "../src/engine-api.ts";
import { APP_LABEL, SERVICE_LABEL } from "../src/labels.ts";
import { containerOwnershipLabels } from "../src/native-ownership.ts";
import { serviceCreateLabels } from "../src/service-create-labels.ts";

const ctx = { providerId: "test", remediation: "Run doctor.", env: {} };
const app = AppId.make("secret-readback");
const labels = { [APP_LABEL]: app, [SERVICE_LABEL]: "web" };

/** An engine that lists `containers()` and answers every inspection with `inspect`. */
const engine = (
  containers: () => ReadonlyArray<unknown>,
  inspect: { readonly status?: number; readonly body: unknown },
) => {
  const requests: string[] = [];
  const api: EngineHttpApi = {
    request: ({ method, path }) =>
      Effect.sync(() => {
        const listing = path.startsWith("/containers/json?");
        requests.push(listing ? "list" : `${method} ${path}`);
        if (listing) return { status: 200, body: JSON.stringify(containers()) };
        const { status = 200, body } = inspect;
        return { status, body: typeof body === "string" ? body : JSON.stringify(body) };
      }),
  };
  const read = (request: ContainerSecretsRequest = { services: ["web"] }, plan?: AppPlan) =>
    readContainerSecrets({ app, ...(plan === undefined ? {} : { plan }) }, request, { api, ctx });
  return { api, requests, read };
};
const plain = (held: ReadonlyArray<ContainerSecrets>) =>
  held.map(({ environment, ...container }) => ({
    ...container,
    environment: Object.fromEntries(
      Object.entries(environment).map(([name, value]) => [name, Redacted.value(value)]),
    ),
  }));

test("returns what a container was created with, splitting each variable at its first equals sign", async () => {
  const id = "created-with";
  const own = { ...labels, "dev.lando.redacted-env": '["SALUTE","GONE"]' };
  const { read } = engine(() => [{ Id: id, Labels: own }], {
    body: { Config: { Labels: own, Env: ["SALUTE=a=b=c", "PLAIN=visible", "EMPTY=", "BARE"] } },
  });

  const held = await Effect.runPromise(read());

  expect(plain(held)).toEqual([
    {
      containerId: id,
      service: "web",
      environment: { SALUTE: "a=b=c", PLAIN: "visible" },
      secretVariables: ["SALUTE", "GONE"],
      imageDefaults: [],
      files: [],
    },
  ]);
  expect(JSON.stringify(held)).not.toContain("a=b=c");
});

test("skips containers that are not one of the app's services", async () => {
  const { requests, read } = engine(
    () => [
      { Id: "omitted-labels" },
      { Id: "null-labels", Labels: null },
      { Id: "no-service", Labels: { [APP_LABEL]: app } },
      { Id: "null-environment", Labels: labels },
    ],
    { body: { Config: { Env: null } } },
  );

  expect(plain(await Effect.runPromise(read()))).toMatchObject([
    { containerId: "null-environment", environment: {} },
  ]);
  expect(requests).toEqual(["list", "GET /containers/null-environment/json"]);
});

test("a container removed after the listing, or before it, contributes nothing", async () => {
  const { read } = engine(() => [{ Id: "removed", Labels: labels }], { status: 404, body: "gone" });

  expect(await Effect.runPromise(read())).toEqual([]);
  expect(await Effect.runPromise(read({ services: [], containerIds: ["removed-before"] }))).toEqual([]);
});

test.each([
  ["invalid JSON", { body: "private-canary" }, "ProviderInternalError"],
  ["an invalid environment", { body: { Config: { Env: [1, "A=private-canary"] } } }, "ProviderInternalError"],
  [
    "a label that is no list of names",
    { body: { Config: { Env: ["A=private-canary"], Labels: { "dev.lando.redacted-env": "A" } } } },
    "ProviderInternalError",
  ],
  ["a refusal", { status: 403, body: "private-canary" }, "ProviderUnavailableError"],
] as const)("%s fails the read of a requested container without its body", async (label, inspect, tag) => {
  const { read } = engine(() => [{ Id: `broken ${label}`, Labels: labels }], inspect);

  const error = await Effect.runPromise(Effect.flip(read()));

  expect(error).toMatchObject({ _tag: tag, operation: "readContainerSecrets" });
  expect(JSON.stringify(error)).not.toContain("private-canary");
});

test("a transport failure discards its cause", async () => {
  const api: EngineHttpApi = {
    request: () =>
      Effect.fail(
        new ProviderUnavailableError({
          providerId: "test",
          operation: "request",
          message: "transport-private-canary",
          remediation: "Retry.",
        }),
      ),
  };
  const read = readContainerSecrets({ app }, { services: ["web"] }, { api, ctx });

  const error = await Effect.runPromise(Effect.flip(read));

  expect(error._tag).toBe("ProviderUnavailableError");
  expect(JSON.stringify(error)).not.toContain("transport-private-canary");
});

test("inspects a container once while it exists, and again after it was gone", async () => {
  let id = "cache-first";
  const { requests, read } = engine(() => [{ Id: id, Labels: labels }], { body: { Config: { Env: [] } } });
  for (const next of ["cache-first", "cache-first", "cache-next", "cache-first"]) {
    id = next;
    await Effect.runPromise(read());
  }

  expect(requests.filter((request) => request !== "list")).toEqual([
    "GET /containers/cache-first/json",
    "GET /containers/cache-next/json",
    "GET /containers/cache-first/json",
  ]);
});

test("what one engine answered is never taken for another engine's container", async () => {
  const holding = (value: string) =>
    engine(() => [{ Id: "same-id", Labels: labels }], { body: { Config: { Env: [`A=${value}`] } } });

  for (const value of ["first", "second"])
    expect(plain(await Effect.runPromise(holding(value).read()))).toMatchObject([
      { environment: { A: value } },
    ]);
});

const ownedPlan = (services: Readonly<Record<string, ServicePlan>> = {}) => {
  // The plan's location differs from its canonical owner root, as below a linked directory.
  const appRoot = AbsolutePath.make("/private/apps/secret-readback");
  return makeAppPlanFixture({
    id: app,
    name: app,
    slug: app,
    root: AbsolutePath.make("/apps/secret-readback"),
    identity: {
      appRoot,
      dataRoot: AbsolutePath.make("/lando-data/mine"),
      ownerKey: appIdentityKey("owner", appRoot),
    },
    services,
  });
};

test("matches containers by the owner root and data root their labels were written with", async () => {
  const plan = ownedPlan();
  const own: Readonly<Record<string, string>> = containerOwnershipLabels(plan, "web");
  const { [LANDO_DATA_ROOT_LABEL]: _dataRoot, ...older } = own;
  const { read } = engine(
    () => [
      { Id: "owned", Labels: own },
      { Id: "before-the-data-root-label", Labels: older },
      { Id: "other-install", Labels: { ...own, [LANDO_DATA_ROOT_LABEL]: "/lando-data/theirs" } },
      { Id: "other-root", Labels: { ...own, "dev.lando.app-root": plan.root } },
    ],
    { body: { Config: { Env: [] } } },
  );

  const held = await Effect.runPromise(read({ services: ["web"] }, plan));

  expect(held.map(({ containerId }) => containerId)).toEqual(["owned", "before-the-data-root-label"]);
});

// Prepare jobs, dependency jobs, schedule sidecars, and one-off copies are all created from a service
// plan, through these labels.
test("every planned container names the variables and files a secret supplies", () => {
  const service = makeServicePlanFixture({
    type: "test",
    environment: {
      REFERENCE: { _tag: "SecretRef", reference: "R" },
      COMPOSED: { _tag: "BoundText", parts: ["a", { reference: "C", encoding: "raw" }] },
      LITERAL: "plain",
    },
  });

  expect(serviceCreateLabels(ownedPlan({ [service.name]: service }), service).planned).toMatchObject({
    "dev.lando.redacted-env": '["COMPOSED","REFERENCE"]',
  });
});
