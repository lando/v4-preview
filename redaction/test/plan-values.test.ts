import { expect, test } from "bun:test";
import { sha256Hex } from "@lando/sdk/digest";
import { AppPlan, BUILD_PREPARE_JOB_EXTENSION_KEY, CLONED_SERVICE_PROVENANCE_KEY } from "@lando/sdk/schema";
import { Schema } from "effect";
import {
  classifyLoweredEnvRedaction,
  planRedactionValues,
  sensitivePlanCandidates,
} from "../src/plan-values.ts";

const planWithServices = (services: Readonly<Record<string, Readonly<Record<string, unknown>>>>) =>
  Schema.decodeUnknownSync(AppPlan)({
    id: "proof",
    name: "proof",
    slug: "proof",
    root: "/tmp/proof",
    provider: "test",
    primaryService: Object.keys(services)[0],
    services: Object.fromEntries(
      Object.entries(services).map(([name, overrides]) => [
        name,
        {
          name,
          type: "test",
          provider: "test",
          environment: {},
          mounts: [],
          endpoints: [],
          routes: [],
          dependsOn: [],
          hostAliases: [],
          metadata: { resolvedAt: "2026-10-21T00:00:00Z", source: "test", runtime: 4 },
          extensions: {},
          processUser: { source: "image" },
          ...overrides,
        },
      ]),
    ),
    routes: [],
    stores: [],
    fileSync: [],
    events: {},
    metadata: { resolvedAt: "2026-10-21T00:00:00Z", source: "test", runtime: 4 },
    extensions: {},
  });

const planWithService = (
  name: string,
  environment: Readonly<Record<string, unknown>>,
  overrides: Readonly<Record<string, unknown>> = {},
) => planWithServices({ [name]: { environment, ...overrides } });

const planWith = (
  environment: Readonly<Record<string, unknown>>,
  dotenv?: { readonly file: string; readonly values: Readonly<Record<string, string>> },
) => planWithService("db", environment, dotenv === undefined ? {} : { dotenv });

test("requires a matching current digest before classifying whole-token values", () => {
  const plan = {
    ...planWith({ DB_PASSWORD: "wordpress", API_TOKEN: "changed-token" }),
    committedLiteralDigests: [sha256Hex("wordpress"), sha256Hex("old-token")],
  };
  const values = planRedactionValues(plan);
  expect(values.wholeToken).toEqual(["wordpress"]);
  expect(values.substring).toEqual(["changed-token"]);
});

test("committed bytes retain whole-token mode under unrelated secret-named keys", () => {
  const plan = {
    ...planWith({ DB_PASSWORD: "wordpress", API_TOKEN: "wordpress" }),
    committedLiteralDigests: [sha256Hex("wordpress")],
  };
  const values = planRedactionValues(plan);
  expect(values.substring).toEqual([]);
  expect(values.wholeToken).toEqual(["wordpress"]);
  expect(values.wholeTokenValues).toEqual(new Set(["wordpress"]));
});

test("excludes descriptors and current public identities without trusting retained refs", () => {
  const plan = planWith({
    MYSQL_USER: "wp",
    MYSQL_PASSWORD: "wp",
    DB_PASSWORD: "lando",
    API_TOKEN: { _tag: "SecretRef", reference: "DB" },
  });
  const values = planRedactionValues(plan);
  expect(values.substring).toEqual([]);
  expect(values.wholeToken).toEqual([]);
  expect(values.publicValues).toEqual(new Set(["wp", "lando"]));
});

test("inventories effective tooling steps and compiled event environments by exact path", () => {
  const plan = {
    ...planWith({ DB_PASSWORD: "database-private" }),
    extensions: {
      "@lando/core/effective-tooling": {
        tasks: {
          run: {
            env: { API_TOKEN: "task-private" },
            cmds: [{ cmd: "true", env: { DB_PASSWORD: "step-private" } }],
          },
        },
      },
    },
    events: {
      "post-start": [
        {
          step: { cmd: "true", env: { API_TOKEN: "event-private" } },
          source: "project",
          sourceIndex: 0,
          status: "active",
        },
      ],
    },
  } satisfies AppPlan;
  expect([...sensitivePlanCandidates(plan)].map(({ path }) => path)).toEqual([
    ["services", "db", "environment", "DB_PASSWORD"],
    ["extensions", "@lando/core/effective-tooling", "tasks", "run", "env", "API_TOKEN"],
    ["extensions", "@lando/core/effective-tooling", "tasks", "run", "cmds", 0, "env", "DB_PASSWORD"],
    ["events", "post-start", 0, "step", "env", "API_TOKEN"],
  ]);
});

test("inventories secret-named dotenv values and masks them value-only", () => {
  // Given a password that exists only in the file Lando writes.
  const plan = planWith({}, { file: ".env", values: { DB_PASSWORD: "dotenv-private", APP_NAME: "laravel" } });
  // When the plan occurrence inventory is read.
  const values = planRedactionValues(plan);
  // Then the secret-named value is masked and the ordinary name is not inventoried.
  expect(values.substring).toContain("dotenv-private");
  expect(values.substring).not.toContain("laravel");
  expect([...sensitivePlanCandidates(plan)].map(({ path }) => path)).toEqual([
    ["services", "db", "dotenv", "values", "DB_PASSWORD"],
  ]);
});

test("classifyLoweredEnvRedaction uses committed bytes under any secret-named key", () => {
  const wholeToken = new Set(["wordpress"]);
  const matched = classifyLoweredEnvRedaction({ DB_PASSWORD: "wordpress", PATH: "/usr/bin" }, { wholeToken });
  expect(matched).toEqual({ substring: [], wholeToken: ["wordpress"] });

  const differentKey = classifyLoweredEnvRedaction({ API_TOKEN: "wordpress" }, { wholeToken });
  expect(differentKey).toEqual({ substring: [], wholeToken: ["wordpress"] });

  const differentValue = classifyLoweredEnvRedaction({ DB_PASSWORD: "other-secret-value" }, { wholeToken });
  expect(differentValue).toEqual({ substring: ["other-secret-value"], wholeToken: [] });

  const mixed = classifyLoweredEnvRedaction(
    { DB_PASSWORD: "wordpress", API_TOKEN: "wordpress" },
    { wholeToken },
  );
  expect(mixed).toEqual({ substring: [], wholeToken: ["wordpress"] });
});

test("classifyLoweredEnvRedaction omits public identities", () => {
  const values = classifyLoweredEnvRedaction(
    { MYSQL_USER: "wp", MYSQL_PASSWORD: "wp", DB_PASSWORD: "lando" },
    { wholeToken: new Set(["lando"]) },
  );
  expect(values).toEqual({ substring: [], wholeToken: [] });
});

test("includes proxy URL credentials from a service environment as substring values", () => {
  const plan = planWith({
    http_proxy: "http://proxyuser:proxypass-hunter2@127.0.0.1:3128",
    DB_PASSWORD: "db-private",
  });

  const values = planRedactionValues(plan);

  expect(values.substring).toEqual(expect.arrayContaining(["proxypass-hunter2", "proxyuser", "db-private"]));
  // The inventory itself stays secret-name based; proxy keys are an additional redaction source.
  expect([...sensitivePlanCandidates(plan)].map(({ path }) => path)).not.toContainEqual([
    "services",
    "db",
    "environment",
    "http_proxy",
  ]);
});

test("classifyLoweredEnvRedaction includes proxy URL credentials for uppercase proxy keys", () => {
  const values = classifyLoweredEnvRedaction({
    HTTPS_PROXY: "http://lower-user:lower-pass@127.0.0.1:3128",
    FTP_PROXY: "ftp://ftp-user:ftp-pass@127.0.0.1:21",
  });

  expect(values.substring).toEqual(
    expect.arrayContaining(["lower-user", "lower-pass", "ftp-user", "ftp-pass"]),
  );
  expect(values.wholeToken).toEqual([]);
});

test("omits public proxy userinfo", () => {
  const values = classifyLoweredEnvRedaction(
    { ALL_PROXY: "http://proxyuser:proxypass@127.0.0.1:3128" },
    { publicValues: new Set(["proxyuser"]) },
  );

  expect(values.substring).toEqual(["proxypass"]);
});

const cacheKeyPath = "/etc/lando/certs/leaf/cache.key";
const generatedCerts = {
  cn: "cache.proof.internal",
  sans: ["cache", "cache.proof.internal"],
  caId: "mkcert",
};
const readOnlyKeyBind = (target = cacheKeyPath) => ({
  type: "bind",
  source: "/host/certs/cache.key",
  target,
  readOnly: true,
  realization: "passthrough",
});

test("omits the planned LANDO_SERVICE_KEY leaf path for a generated certificate", () => {
  const plan = planWithService(
    "cache",
    { LANDO_SERVICE_KEY: cacheKeyPath },
    { certs: generatedCerts, mounts: [readOnlyKeyBind()] },
  );

  const values = planRedactionValues(plan);

  expect([...sensitivePlanCandidates(plan)].map(({ path }) => path)).not.toContainEqual([
    "services",
    "cache",
    "environment",
    "LANDO_SERVICE_KEY",
  ]);
  expect(values.substring).not.toContain(cacheKeyPath);
  expect(values.wholeToken).not.toContain(cacheKeyPath);
  expect(values.publicValues.has(cacheKeyPath)).toBe(false);
});

test("omits the planned LANDO_SERVICE_KEY leaf path for a custom certificate", () => {
  const plan = planWithService(
    "cache",
    { LANDO_SERVICE_KEY: cacheKeyPath },
    {
      mounts: [readOnlyKeyBind()],
      extensions: { "@lando/core/certs": "custom" },
    },
  );

  const values = planRedactionValues(plan);

  expect([...sensitivePlanCandidates(plan)].map(({ path }) => path)).not.toContainEqual([
    "services",
    "cache",
    "environment",
    "LANDO_SERVICE_KEY",
  ]);
  expect(values.substring).not.toContain(cacheKeyPath);
  expect(values.publicValues.has(cacheKeyPath)).toBe(false);
});

test.each([
  {
    name: "a user secret",
    environment: { LANDO_SERVICE_KEY: "my-real-secret" },
    overrides: {},
  },
  {
    name: "no certificate intent",
    environment: { LANDO_SERVICE_KEY: cacheKeyPath },
    overrides: { mounts: [readOnlyKeyBind()] },
  },
  {
    name: "a non-canonical value",
    environment: { LANDO_SERVICE_KEY: "my-real-secret" },
    overrides: { certs: generatedCerts, mounts: [readOnlyKeyBind()] },
  },
  {
    name: "no read-only bind at the target",
    environment: { LANDO_SERVICE_KEY: cacheKeyPath },
    overrides: { certs: generatedCerts },
  },
  {
    name: "a writable bind at the target",
    environment: { LANDO_SERVICE_KEY: cacheKeyPath },
    overrides: { certs: generatedCerts, mounts: [{ ...readOnlyKeyBind(), readOnly: false }] },
  },
  {
    name: "a volume at the target",
    environment: { LANDO_SERVICE_KEY: cacheKeyPath },
    overrides: {
      certs: generatedCerts,
      mounts: [{ type: "volume", store: "certs", target: cacheKeyPath, readOnly: true }],
    },
  },
])("still collects LANDO_SERVICE_KEY when the service has $name", ({ environment, overrides }) => {
  const plan = planWithService("cache", environment, overrides);

  expect([...sensitivePlanCandidates(plan)].map(({ path }) => path)).toContainEqual([
    "services",
    "cache",
    "environment",
    "LANDO_SERVICE_KEY",
  ]);
  expect(planRedactionValues(plan).substring).toContain(environment.LANDO_SERVICE_KEY);
});

test("collects another secret env var that holds the planned leaf key path", () => {
  const plan = planWithService(
    "cache",
    { LANDO_SERVICE_KEY: cacheKeyPath, API_KEY: cacheKeyPath },
    { certs: generatedCerts, mounts: [readOnlyKeyBind()] },
  );

  const values = planRedactionValues(plan);

  expect([...sensitivePlanCandidates(plan)].map(({ path }) => path)).toEqual([
    ["services", "cache", "environment", "API_KEY"],
  ]);
  expect(values.substring).toContain(cacheKeyPath);
  expect(values.publicValues.has(cacheKeyPath)).toBe(false);
});

const prepareJobPlan = (
  prepare: Readonly<Record<string, unknown>> = {},
  parent: Readonly<Record<string, unknown>> = {
    environment: { LANDO_SERVICE_KEY: cacheKeyPath },
    certs: generatedCerts,
    mounts: [readOnlyKeyBind()],
  },
) =>
  planWithServices({
    cache: parent,
    "cache-prepare": {
      environment: { LANDO_SERVICE_KEY: cacheKeyPath },
      mounts: [readOnlyKeyBind()],
      provenance: {
        [CLONED_SERVICE_PROVENANCE_KEY]: {
          feature: BUILD_PREPARE_JOB_EXTENSION_KEY,
          from: "cache",
        },
      },
      extensions: { [BUILD_PREPARE_JOB_EXTENSION_KEY]: { consumer: "cache", digest: "digest" } },
      ...prepare,
    },
  });

test("omits the inherited LANDO_SERVICE_KEY leaf path on a cloned build.prepare job", () => {
  const plan = prepareJobPlan();

  const values = planRedactionValues(plan);

  expect([...sensitivePlanCandidates(plan)].map(({ path }) => path)).toEqual([]);
  expect(values.substring).not.toContain(cacheKeyPath);
  expect(values.wholeToken).not.toContain(cacheKeyPath);
  expect(values.publicValues.has(cacheKeyPath)).toBe(false);
});

test.each([
  {
    name: "overrides the inherited key with a user secret",
    prepare: { environment: { LANDO_SERVICE_KEY: "my-real-secret" } },
    collected: "my-real-secret",
  },
  {
    name: "drops the inherited read-only key bind",
    prepare: { mounts: [] },
    collected: cacheKeyPath,
  },
])("still collects the prepare job's LANDO_SERVICE_KEY when it $name", ({ prepare, collected }) => {
  const plan = prepareJobPlan(prepare);

  const values = planRedactionValues(plan);

  expect([...sensitivePlanCandidates(plan)].map(({ path }) => path)).toContainEqual([
    "services",
    "cache-prepare",
    "environment",
    "LANDO_SERVICE_KEY",
  ]);
  expect(values.substring).toContain(collected);
  expect(values.publicValues.has(cacheKeyPath)).toBe(false);
});

test("still collects an inherited LANDO_SERVICE_KEY when its cloned parent has no certificate intent", () => {
  const plan = prepareJobPlan(
    {},
    {
      environment: { LANDO_SERVICE_KEY: cacheKeyPath },
      mounts: [readOnlyKeyBind()],
    },
  );

  expect([...sensitivePlanCandidates(plan)].map(({ path }) => path)).toContainEqual([
    "services",
    "cache-prepare",
    "environment",
    "LANDO_SERVICE_KEY",
  ]);
});

test("a count of tokens in a plan is no secret", () => {
  const environment = { MAX_TOKENS: "128000", ACCESS_TOKEN: "128001", LANDO_SECRET_MAX_TOKENS: "128002" };
  const values = planRedactionValues(planWithService("web", environment));
  expect([...values.substring, ...values.wholeToken]).toEqual(["128001", "128002"]);
  expect(classifyLoweredEnvRedaction(environment).substring).toEqual(["128001", "128002"]);
});
