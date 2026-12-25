import { describe, expect, test } from "bun:test";
import { redactValueWithPolicy, structuralRedaction } from "@lando/sdk/command-result";
import { encodeLandofileSourceValue, override, reset } from "@lando/sdk/landofile";
import { AppPlan, LandofileShape, LandofileSourceTree, ServiceName } from "@lando/sdk/schema";
import { REDACTED, createRedactor } from "@lando/sdk/secrets";
import { makeAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";

const redactor = createRedactor("secrets", { values: ["registered-value"] });
const mask = (value: unknown, side?: "type") =>
  redactValueWithPolicy(redactor, structuralRedaction(LandofileShape, side), value);

describe("definitions under a secret-looking name", () => {
  // Each definition as authored; `reads` is what stays, when it differs from what was written.
  test.each<{ readonly definition: unknown; readonly key: string; readonly reads?: unknown }>([
    {
      key: "services",
      definition: {
        type: "node:22",
        command: "npm start --label registered-value",
        ports: ["8080"],
        environment: { DB_PASSWORD: "hunter2", TEAM: "web" },
        creds: { user: "app", password: "hunter2" },
        networks: { "auth-token": { aliases: ["tokens.internal"] } },
        globals: { "auth-token": "^4.2.1" },
        composer: { packages: { "acme/auth-token": "^2.0" } },
      },
      reads: {
        type: "node:22",
        command: `npm start --label ${REDACTED}`,
        ports: ["8080"],
        environment: { DB_PASSWORD: REDACTED, TEAM: "web" },
        creds: { user: "app", password: REDACTED },
        networks: { "auth-token": { aliases: ["tokens.internal"] } },
        globals: { "auth-token": "^4.2.1" },
        composer: { packages: { "acme/auth-token": "^2.0" } },
      },
    },
    {
      key: "tooling",
      definition: {
        service: "web",
        cmd: "drush upwd admin",
        cmds: [{ cmd: "echo hi", env: { API_TOKEN: "hunter2" } }],
        env: { DB_PASSWORD: "hunter2" },
        vars: { API_TOKEN: "hunter2", SECRET_ID: { sh: "echo hunter2" } },
        flags: {
          password: {
            alias: "p",
            description: "The new one",
            deprecated: { since: "1.0.0", note: "Use --new" },
            default: "hunter2",
          },
        },
        args: { token: { description: "Which one", prompt: { message: "Token?" }, choices: ["hunter2"] } },
      },
      reads: {
        service: "web",
        cmd: "drush upwd admin",
        cmds: [{ cmd: "echo hi", env: { API_TOKEN: REDACTED } }],
        env: { DB_PASSWORD: REDACTED },
        vars: { API_TOKEN: REDACTED, SECRET_ID: { sh: REDACTED } },
        flags: {
          password: {
            alias: "p",
            description: "The new one",
            deprecated: { since: "1.0.0", note: "Use --new" },
            default: REDACTED,
          },
        },
        args: { token: { description: "Which one", prompt: { message: "Token?" }, choices: [REDACTED] } },
      },
    },
    { key: "tooling", definition: "drush upwd admin" },
    { key: "volumes", definition: { name: "shared", external: true } },
    { key: "networks", definition: { driver: "bridge" } },
    { key: "configs", definition: { file: "./token.conf" } },
    { key: "sync", definition: { service: "db", path: "/data" } },
    { key: "proxy", definition: ["tokens.lndo.site:8080", { hostname: "t.lndo.site", port: 80 }] },
    { key: "events", definition: ["echo done", { cmd: "echo two" }] },
    {
      key: "toolingIncludes",
      definition: { file: "./tasks.yml", aliases: ["t"], vars: { API_TOKEN: "hunter2" } },
      reads: { file: "./tasks.yml", aliases: ["t"], vars: { API_TOKEN: REDACTED } },
    },
    {
      key: "remotes",
      definition: { source: "acquia", site: "main", api_token: "hunter2" },
      reads: { source: "acquia", site: "main", api_token: REDACTED },
    },
  ])("$key keeps the definition and masks the secrets inside it", ({ key, definition, reads }) => {
    const name = key === "events" ? "post-reset-password" : "auth-token";
    expect(mask({ [key]: { [name]: definition } })).toEqual({ [key]: { [name]: reads ?? definition } });
  });

  test("the decoded side reads the same", () => {
    const task = { service: "web", cmd: "echo hi", env: { DB_PASSWORD: "hunter2" } };
    expect(mask({ tooling: { "reset-password": task } }, "type")).toEqual({
      tooling: { "reset-password": { ...task, env: { DB_PASSWORD: REDACTED } } },
    });
  });

  test("a free-form extension still hides everything under a secret name", () => {
    expect(
      mask({ "x-tokens": { note: "hunter2" }, "x-data": { credentials: { github: "hunter2" } } }),
    ).toEqual({ "x-tokens": REDACTED, "x-data": { credentials: REDACTED } });
  });

  test("a plan keeps a secret-looking service readable and masks its environment", () => {
    const plan = makeAppPlanFixture({
      services: {
        "auth-token": makeServicePlanFixture({
          name: ServiceName.make("auth-token"),
          type: "node:22",
          environment: { DB_PASSWORD: "hunter2" },
        }),
      },
      networking: {
        perAppBridge: null,
        sharedNetworkMembership: {
          name: "shared",
          aliases: { [ServiceName.make("auth-token")]: ["auth-token.app.internal"] },
        },
      },
    });
    const masked = redactValueWithPolicy(redactor, structuralRedaction(AppPlan, "type"), plan);
    expect(masked).toMatchObject({
      services: { "auth-token": { type: "node:22", environment: { DB_PASSWORD: REDACTED } } },
      networking: {
        sharedNetworkMembership: { aliases: { "auth-token": ["auth-token.app.internal"] } },
      },
    });
    expect(JSON.stringify(masked)).not.toContain("hunter2");
  });
});

describe("an authored Landofile, before Lando resolves it", () => {
  const authored = (value: unknown) =>
    redactValueWithPolicy(
      createRedactor("secrets"),
      structuralRedaction(LandofileSourceTree),
      encodeLandofileSourceValue(value),
    );
  const service = {
    image: "registry.example.com/{{ app.name }}:1",
    command: "npm start",
    environment: { DB_PASSWORD: "hunter2", PORT_TOKEN: 80_000_001, TEAM: "web" },
  };
  const readable = {
    ...service,
    environment: { DB_PASSWORD: REDACTED, PORT_TOKEN: REDACTED, TEAM: "web" },
  };

  // `reads` is what stays, when it differs from what was written.
  test.each<{ readonly form: string; readonly written: unknown; readonly reads?: unknown }>([
    {
      form: "a service",
      written: { services: { "auth-token": service } },
      reads: { services: { "auth-token": readable } },
    },
    {
      form: "a variable list",
      written: { services: { "auth-token": { environment: ["DB_PASSWORD=hunter2", "TEAM=web"] } } },
      reads: { services: { "auth-token": { environment: [`DB_PASSWORD=${REDACTED}`, "TEAM=web"] } } },
    },
    {
      form: "replaced and removed members",
      written: {
        services: override({ "auth-token": override(service), "old-token": reset() }),
        tooling: { "reset-password": override("drush upwd admin") },
      },
      reads: {
        services: override({ "auth-token": override(readable), "old-token": reset() }),
      },
    },
    {
      form: "a replaced secret",
      written: { services: { web: { environment: { DB_PASSWORD: override("hunter2") } } } },
      reads: { services: { web: { environment: { DB_PASSWORD: override(REDACTED) } } } },
    },
    {
      form: "a variant",
      written: {
        variants: [{ when: "{{ recipe.api }}", config: { services: { "auth-token": service } } }],
      },
      reads: {
        variants: [{ when: "{{ recipe.api }}", config: { services: { "auth-token": readable } } }],
      },
    },
    { form: "a one-line task", written: { tooling: { "reset-password": "drush upwd {{ recipe.user }}" } } },
    {
      form: "Compose secrets",
      written: {
        secrets: { db_password: { file: "./db.txt" } },
        services: { web: { secrets: ["db_password", { source: "db_password", target: "/run/db" }] } },
      },
    },
  ])("$form keeps the definition and masks the secrets inside it", ({ written, reads }) => {
    const expected = { ...(written as object), ...(reads as object | undefined) };
    expect(authored(written)).toEqual(encodeLandofileSourceValue(expected));
  });

  test.each<{ readonly form: string; readonly written: unknown }>([
    { form: "text where a service belongs", written: { services: { "auth-token": "hunter2" } } },
    { form: "a list where a service belongs", written: { services: { "auth-token": ["hunter2"] } } },
    {
      form: "a key the schema does not know",
      written: { services: { "auth-token": { image: "node", bogus: "hunter2" } } },
    },
    { form: "a misspelled section", written: { service: { "auth-token": { command: "hunter2" } } } },
    { form: "a secret's content", written: { secrets: { db_password: { content: "hunter2" } } } },
    { form: "a document that is a list", written: [{ services: { "auth-token": { command: "hunter2" } } }] },
    {
      form: "a mapping that looks like a directive",
      written: { "x-tokens": { _tag: "LandofileOverride", value: "hunter2" } },
    },
    {
      form: "an extension",
      written: { "x-deploy": { credentials: { github: "hunter2" } } },
    },
  ])("$form stays masked", ({ written }) => {
    expect(JSON.stringify(authored(written))).not.toContain("hunter2");
  });
});
