import { expect, test } from "bun:test";
import {
  GlobalConfig,
  LandofileAuthoringFragment,
  LandofileShape,
  type SchemaValidationIssueOptions,
  type ValidationIssuePath,
  describeJsonSchemaPath,
  getJsonSchema,
  validationIssuesFromCause,
} from "@lando/sdk/schema";
import { Result, Schema } from "effect";

const options = { errors: "all", onExcessProperty: "error" } as const;

const issuesFor = (
  schema: Schema.ConstraintDecoder<unknown>,
  input: unknown,
  renamedKeys?: SchemaValidationIssueOptions["renamedKeys"],
) => {
  const result = Schema.decodeUnknownResult(schema)(input, options);
  if (Result.isSuccess(result)) throw new Error("Expected invalid input");
  return validationIssuesFromCause(result.failure, {
    input,
    ...(renamedKeys === undefined ? {} : { renamedKeys }),
  });
};

const keyPath = (dotted: string): ValidationIssuePath =>
  dotted.split(".").map((part) => (/^\d+$/u.test(part) ? Number(part) : part));
const holding = (dotted: string): unknown =>
  keyPath(dotted).reduceRight<unknown>(
    (value, key) => (typeof key === "number" ? [value] : { [key]: value }),
    true,
  );
const isKey = (schema: "GlobalConfig" | "LandofileShape", dotted: string): boolean =>
  Result.isSuccess(describeJsonSchemaPath(getJsonSchema(schema), keyPath(dotted)));

test.each([
  { value: true, advice: "set primary: app at the top level" },
  { value: false, advice: "falls back to web" },
])("a service-level primary: $value says what to do about that value", ({ value, advice }) => {
  const input = { services: { app: { primary: value } } };
  expect(issuesFor(LandofileShape, input)).toMatchObject([
    { path: ["services", "app", "primary"], suggestion: expect.stringContaining(advice) },
  ]);
  expect(issuesFor(LandofileAuthoringFragment, { variants: [{ when: true, config: input }] })).toContainEqual(
    expect.objectContaining({
      path: ["variants", 0, "config", "services", "app", "primary"],
      suggestion: expect.stringContaining(advice),
    }),
  );
});

test.each([
  ["env_file", "serviceDefaults.env_file"],
  ["agentEnv", "agentEnv.enabled"],
  ["commandAliases.disabled", "commandAliases.excludes"],
  ["sshAgent.sidecar", "sshAgent.mode"],
  ["include", "includes"],
  ["toolingIncludes", "includes"],
  ["proxy", "services.web.routes"],
  ["services.web.primary", "primary"],
  ["services.web.workingDirectory", "services.web.working_dir"],
  ["services.web.envFile", "services.web.env_file"],
  ["services.web.dependsOn", "services.web.depends_on"],
  ["services.web.certs", "services.web.tls.cert"],
  ["services.web.security", "services.web.tls.ca"],
  ["services.web.ports.0.hostIp", "services.web.ports.0.host_ip"],
  ["services.web.ports.0.appProtocol", "services.web.ports.0.app_protocol"],
  ["services.web.volumes.0.readOnly", "services.web.volumes.0.read_only"],
  ["services.web.volumes.0.createHostPath", "services.web.volumes.0.bind.create_host_path"],
  ["services.web.volumes.0.bind.createHostPath", "services.web.volumes.0.bind.create_host_path"],
  ["services.web.volumes.0.subpath", "services.web.volumes.0.volume.subpath"],
  ["services.web.build.dockerfileInline", "services.web.build.dockerfile_inline"],
  ["services.web.db_client", "services.web.dbClient"],
  ["services.web.config", "services.web.configFiles"],
  ["services.web.scanner.timeout", "services.web.scanner.timeoutMs"],
  ["services.web.healthcheck.startInterval", "services.web.healthcheck.startIntervalSeconds"],
  ["services.web.readiness.startInterval", "services.web.readiness.startIntervalSeconds"],
])("a Landofile refuses %s and names %s, also inside a variant", (old, current) => {
  expect(isKey("LandofileShape", current)).toBe(true);
  for (const [schema, input, prefix] of [
    [LandofileShape, holding(old), []],
    [LandofileAuthoringFragment, holding(old), []],
    [
      LandofileAuthoringFragment,
      { variants: [{ when: true, config: holding(old) }] },
      ["variants", 0, "config"],
    ],
  ] as const)
    expect(issuesFor(schema, input).filter(({ reason }) => reason === "key.renamed")).toMatchObject([
      {
        path: [...prefix, ...keyPath(old)],
        suggestion: expect.stringContaining(String(keyPath(current).at(-1))),
      },
    ]);
});

test("an old include key in a variant points to the top level, where includes belongs", () => {
  for (const key of ["include", "toolingIncludes"]) {
    const atRoot = issuesFor(LandofileAuthoringFragment, { [key]: true });
    const inVariant = issuesFor(LandofileAuthoringFragment, { variants: [{ config: { [key]: true } }] });
    expect(atRoot).not.toMatchObject([{ suggestion: expect.stringContaining("variant") }]);
    expect(inVariant).toMatchObject([
      { path: ["variants", 0, "config", key], suggestion: expect.stringContaining("top level") },
    ]);
  }
});

test.each([
  ["defaultProviderId", "defaultProvider"],
  ["defaultRouterService", "defaultRouter"],
  ["proxy.defaultDomain", "router.defaultDomain"],
  ["renderer", "defaultRenderer"],
  ["allowLoadOutsideRoot", "landofileLoad.allowOutsideRoot"],
  ["network.ca.injectIntoServices", "serviceDefaults.tls.ca.inherit"],
  ["network.ca.certs", "tls.ca"],
  ["network.proxy.injectIntoServices", "serviceDefaults.outboundProxy.inherit"],
  ["network.proxy.http", "outboundProxy"],
  ["network.redirects.allowPrivateHosts", "outboundRedirects"],
  ["sshAgent.sidecar", "sshAgent.mode"],
  ["commandAliases.disabled", "commandAliases.excludes"],
  ["appEnv", "serviceDefaults.environment"],
  ["appLabels", "serviceDefaults.labels"],
  ["scanner.timeout", "scanner.timeoutMs"],
])("config.yml does not know %s and names %s", (old, current) => {
  expect(isKey("GlobalConfig", current)).toBe(true);
  expect(issuesFor(GlobalConfig, holding(old), "config")).toMatchObject([
    { reason: "key.renamed", suggestion: expect.stringContaining(` is now ${current}.`) },
  ]);
});

test("each document names only its own renamed keys", () => {
  const [proxy] = issuesFor(GlobalConfig, { proxy: { web: ["a.lndo.site"] } }, "config");
  expect(proxy?.reason).toBeUndefined();
  const renderer = issuesFor(LandofileShape, { renderer: "json" }).find(({ path }) => path[0] === "renderer");
  expect(renderer?.reason).toBeUndefined();
});

test.each([
  { command: "app:info" },
  { command: "app:info", flags: { format: "json" }, ignoreError: true },
  { command: "app:info", for: ["a"] },
])("an event step with command: reports only the rename: %j", (step) => {
  const input = { name: "renamed-keys", events: { "post-start": ["echo hi", step] } };
  for (const schema of [LandofileAuthoringFragment, LandofileShape])
    expect(issuesFor(schema, input)).toEqual([
      expect.objectContaining({
        path: ["events", "post-start", 1, "command"],
        reason: "key.renamed",
        suggestion: "Rename command to lando.",
      }),
    ]);
});

const pin = 'To limit which Lando versions can run this app, set lando: "^4"';
test.each([
  [{ runtime: 4 }, ["runtime"], '"runtime" was removed.', `Remove runtime. ${pin}.`],
  [
    { version: "3.9" },
    ["version"],
    '"version" was removed. Only a Compose file has one.',
    `Remove version. ${pin}.`,
  ],
  [
    { services: { web: { api: 4, type: "node" } } },
    ["services", "web", "api"],
    '"api" was removed. Lando 4 has one service format.',
    `Remove api. ${pin} at the top level.`,
  ],
])("an old version marker reports only its removal: %j", (input, path, message, suggestion) => {
  for (const schema of [LandofileAuthoringFragment, LandofileShape])
    expect(issuesFor(schema, input)).toEqual([
      expect.objectContaining({ path, reason: "key.renamed", message, suggestion }),
    ]);
});

test("a dependency object in a list suggests a Compose condition map", () => {
  const input = { services: { web: { depends_on: [{ service: "db", condition: "service_started" }] } } };
  for (const schema of [LandofileAuthoringFragment, LandofileShape]) {
    expect(issuesFor(schema, input).filter((issue) => issue.reason === "key.renamed")).toEqual([
      expect.objectContaining({
        path: ["services", "web", "depends_on", 0],
        suggestion: expect.stringContaining("depends_on condition map"),
      }),
    ]);
  }
});

test("canonical Compose and Lando spellings do not emit key.renamed", () => {
  const input = {
    name: "renamed-keys-ok",
    serviceDefaults: { env_file: [".env"] },
    services: {
      web: {
        image: "alpine",
        working_dir: "/srv",
        env_file: [".env"],
        depends_on: ["db"],
        ports: [{ target: 80, published: 8080, host_ip: "127.0.0.1", app_protocol: "grpc" }],
        volumes: [
          {
            type: "bind",
            source: "./ro",
            target: "/ro",
            read_only: true,
            bind: { create_host_path: true },
          },
        ],
        build: { context: ".", dockerfile_inline: "FROM alpine" },
        dbClient: false,
        scanner: { timeoutMs: 5000 },
        healthcheck: { command: ["true"], startIntervalSeconds: 2 },
      },
      db: { image: "alpine" },
    },
  };
  for (const schema of [LandofileAuthoringFragment, LandofileShape]) {
    const result = Schema.decodeUnknownResult(schema)(input, options);
    if (Result.isFailure(result)) {
      const renamed = validationIssuesFromCause(result.failure, { input }).filter(
        (issue) => issue.reason === "key.renamed",
      );
      expect(renamed).toEqual([]);
    }
  }
});
