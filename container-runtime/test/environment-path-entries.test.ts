import { expect, test } from "bun:test";
import { Effect, Result } from "effect";
import { createConfigFingerprint } from "../src/create-fingerprint.ts";
import { dockerLifecycleDialect, libpodLifecycleDialect } from "../src/dialect.ts";
import { ENVIRONMENT_PATH_ENTRIES_EXTENSION_KEY } from "../src/environment-path-entries.ts";
import { describeServiceCreate } from "../src/service-create-description.ts";
import {
  containerName,
  createBody,
  ctx,
  fakeApi,
  planFor,
  servicePlan,
} from "./command-supervision-create-fixture.ts";
import { bringUp } from "./support/service-creation.ts";

const entries = { [ENVIRONMENT_PATH_ENTRIES_EXTENSION_KEY]: { APP_PATH: "/lando" } };
const imageWith = (environment: ReadonlyArray<string> | null) => ({
  status: 200,
  body: JSON.stringify({ Config: { Env: environment } }),
});
const imageReads = (requests: ReadonlyArray<{ readonly path: string }>) =>
  requests.filter(({ path }) => path.startsWith("/images/")).length;

for (const dialect of [libpodLifecycleDialect, dockerLifecycleDialect])
  test.each([
    { name: "nothing", image: null, expected: ":/lando" },
    { name: "another variable", image: ["APP_PATH_OLD=/old"], expected: ":/lando" },
    { name: "a path", image: ["APP_PATH=:/image=1"], expected: ":/image=1:/lando" },
    { name: "an empty value", image: ["APP_PATH="], expected: "/lando" },
    { name: "the same directory", image: ["APP_PATH=/lando:/image"], expected: "/lando:/image:/lando" },
  ])(`${dialect.engine}: adds to an image that sets $name, with one image read`, async (scenario) => {
    const service = servicePlan({ extensions: entries });
    const plan = planFor(service);
    const fake = fakeApi(plan, { image: imageWith(scenario.image) });
    await Effect.runPromise(bringUp(plan, { api: fake.api, ctx, dialect }));
    expect(createBody(fake.requests, containerName(service)).Env).toEqual([`APP_PATH=${scenario.expected}`]);
    expect(imageReads(fake.requests)).toBe(1);
  });

test("adds to a planned value without reading the image", async () => {
  const service = servicePlan({ extensions: entries, environment: { APP_PATH: "/own" } });
  const plan = planFor(service);
  const fake = fakeApi(plan, { image: imageWith(["APP_PATH=/image"]) });
  await Effect.runPromise(bringUp(plan, { api: fake.api, ctx }));
  expect(createBody(fake.requests, containerName(service)).Env).toEqual(["APP_PATH=/own:/lando"]);
  expect(imageReads(fake.requests)).toBe(0);
});

test("a kept container reads no image, and a replaced one reads its new image", async () => {
  const service = servicePlan({ extensions: entries });
  const plan = planFor(service);
  let value = "/before";
  const fake = fakeApi(plan, { image: () => imageWith([`APP_PATH=${value}`]) });
  const start = (target: typeof plan) => Effect.runPromise(bringUp(target, { api: fake.api, ctx }));
  await start(plan);
  value = "/after";
  await start(plan);
  expect(imageReads(fake.requests)).toBe(1);
  expect(createBody(fake.requests, containerName(service)).Env).toEqual(["APP_PATH=/before:/lando"]);

  await start(planFor({ ...service, artifact: { kind: "ref", ref: "node:24-alpine" } }));
  expect(imageReads(fake.requests)).toBe(2);
  expect(createBody(fake.requests, containerName(service)).Env).toEqual(["APP_PATH=/after:/lando"]);
});

test("uses the image a forced pull brought", async () => {
  const service = servicePlan({ extensions: entries });
  const plan = planFor(service);
  let value = "/before";
  const fake = fakeApi(plan, {
    image: () => imageWith([`APP_PATH=${value}`]),
    firstCreateMissingImage: true,
  });
  await Effect.runPromise(
    bringUp(plan, {
      api: fake.api,
      ctx,
      retryCreateOnMissingImage: true,
      ensureImage: ({ force }) =>
        Effect.sync(() => {
          if (force) value = "/after";
          return undefined;
        }),
    }),
  );
  expect(createBody(fake.requests, containerName(service)).Env).toEqual(["APP_PATH=/after:/lando"]);
});

test("is part of what makes the container this one", () => {
  const identity = (service: ReturnType<typeof servicePlan>) =>
    Result.getOrThrow(createConfigFingerprint(planFor(service), service, {}));
  const other = { [ENVIRONMENT_PATH_ENTRIES_EXTENSION_KEY]: { APP_PATH: "/other" } };
  const identities = [{}, entries, other].map((extensions) => identity(servicePlan({ extensions })));
  expect(new Set(identities).size).toBe(3);
});

test("the create view says the value extends the image's", () => {
  const service = servicePlan({ extensions: entries, environment: { PLAIN: "x" } });
  expect(describeServiceCreate(planFor(service), service, libpodLifecycleDialect)).toMatchObject({
    environment: [
      { name: "PLAIN", kind: "literal" },
      { name: "APP_PATH", kind: "extends-image" },
    ],
    completedAtStart: ["environment-values"],
  });
});
