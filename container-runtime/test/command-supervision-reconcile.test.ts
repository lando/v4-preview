import { expect, test } from "bun:test";
import { Effect } from "effect";
import { COMMAND_SUPERVISION_EXTENSION_KEY } from "../src/command-supervision.ts";
import { commonContainerLabels } from "../src/plan.ts";
import {
  containerName,
  createBody,
  ctx,
  fakeApi,
  planFor,
  servicePlan,
  supervisorEntrypoint,
} from "./command-supervision-create-fixture.ts";
import { bringUp } from "./support/service-creation.ts";

test.each([
  ["404", { status: 404, body: "{}" }],
  ["malformed json", { status: 200, body: "not json" }],
  ["malformed configuration", { status: 200, body: '{"Config":{"Entrypoint":7}}' }],
] as const)(
  "an image inspect failure (%s) fails the create with its operation named",
  async (_label, image) => {
    const service = servicePlan({ command: "node server.mjs" });
    const fake = fakeApi(planFor(service), { image });
    const failure = await Effect.runPromise(Effect.flip(bringUp(planFor(service), { api: fake.api, ctx })));
    expect(failure).toMatchObject({ operation: "bringUp.create" });
    expect(fake.requests.some((request) => request.path.startsWith("/containers/create?"))).toBe(false);
  },
);

test("a replacement resolves the image before it stops and removes the predecessor", async () => {
  const service = servicePlan({ command: "node server.mjs" });
  const plan = planFor(service);
  // Owned labels with a stale create-config fingerprint: the service is
  // replaced, and the replacement is authorized.
  const fake = fakeApi(plan, {
    existing: [containerName(service)],
    existingLabels: commonContainerLabels(plan, service),
  });
  await Effect.runPromise(bringUp(plan, { api: fake.api, ctx, reconcile: true }));
  const imageIndex = fake.requests.findIndex((request) => request.path.startsWith("/images/"));
  const stopIndex = fake.requests.findIndex(
    (request) => request.method === "POST" && request.path.endsWith("/stop"),
  );
  const deleteIndex = fake.requests.findIndex((request) => request.method === "DELETE");
  expect(imageIndex).toBeGreaterThan(-1);
  expect(stopIndex).toBeGreaterThan(-1);
  expect(deleteIndex).toBeGreaterThan(-1);
  expect(imageIndex).toBeLessThan(stopIndex);
  expect(imageIndex).toBeLessThan(deleteIndex);
});

test("a forced-pull recovery reads the image it will create from again", async () => {
  const service = servicePlan({ command: "node server.mjs" });
  const plan = planFor(service);
  let entrypoint = "first-entrypoint.sh";
  const fake = fakeApi(plan, {
    firstCreateMissingImage: true,
    image: () => ({
      status: 200,
      body: JSON.stringify({ Config: { User: "node", Entrypoint: [entrypoint] } }),
    }),
  });
  await Effect.runPromise(
    bringUp(plan, {
      api: fake.api,
      ctx,
      retryCreateOnMissingImage: true,
      ensureImage: ({ force }) =>
        Effect.sync(() => {
          if (force) entrypoint = "second-entrypoint.sh";
        }),
    }),
  );
  const body = createBody(fake.requests, containerName(service));
  expect(body.Entrypoint).toEqual(supervisorEntrypoint(15, 10, "second-entrypoint.sh"));
  expect(fake.requests.filter((request) => request.path.startsWith("/images/"))).toHaveLength(2);
});

test("host-port recovery after a forced pull creates from the pulled image", async () => {
  const service = servicePlan({
    command: "node server.mjs",
    endpoints: [
      { kind: "published", protocol: "tcp", port: 3000, primary: true, publication: { hostIp: "127.0.0.1" } },
    ],
  });
  const plan = planFor(service);
  let entrypoint = "first-entrypoint.sh";
  // A stale predecessor is replaced, its create forces a pull, and its start hits a taken port.
  const fake = fakeApi(plan, {
    existing: [containerName(service)],
    existingLabels: commonContainerLabels(plan, service),
    firstCreateMissingImage: true,
    firstStartBindRejection: true,
    image: () => ({
      status: 200,
      body: JSON.stringify({ Config: { User: "node", Entrypoint: [entrypoint] } }),
    }),
  });
  await Effect.runPromise(
    bringUp(plan, {
      api: fake.api,
      ctx,
      reconcile: true,
      retryCreateOnMissingImage: true,
      ensureImage: ({ force }) =>
        Effect.sync(() => {
          if (force) entrypoint = "second-entrypoint.sh";
        }),
    }),
  );
  const creates = fake.requests.filter(
    (request) => request.method === "POST" && request.path.startsWith("/containers/create?"),
  );
  expect(creates).toHaveLength(3);
  expect(createBody(fake.requests, containerName(service)).Entrypoint).toEqual(
    supervisorEntrypoint(15, 10, "second-entrypoint.sh"),
  );
});

test("an unusable stop signal fails before any existing container is touched", async () => {
  const service = servicePlan({
    command: "node server.mjs",
    extensions: {
      [COMMAND_SUPERVISION_EXTENSION_KEY]: "service-run",
      compose: { stop_signal: "BANANA" },
    },
  });
  const name = containerName(service);
  const fake = fakeApi(planFor(service), { existing: [name] });
  const failure = await Effect.runPromise(Effect.flip(bringUp(planFor(service), { api: fake.api, ctx })));
  expect(failure).toMatchObject({ _tag: "ServiceStartError", service: "web", operation: "bringUp.create" });
  expect(fake.requests.some((request) => request.method === "DELETE")).toBe(false);
  expect(fake.requests.some((request) => request.path.endsWith("/stop"))).toBe(false);
  expect(fake.requests.some((request) => request.path.startsWith("/containers/create?"))).toBe(false);
  expect(fake.containers.get(name)?.id).toBe(`id-${name}`);
});
