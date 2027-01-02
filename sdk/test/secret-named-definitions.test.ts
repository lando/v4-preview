import { describe, expect, test } from "bun:test";
import { redactValueWithPolicy, structuralRedaction } from "@lando/sdk/command-result";
import { encodeLandofileSourceValue, isLandofileOverride, override, reset } from "@lando/sdk/landofile";
import * as publicSchemas from "@lando/sdk/schema";
import {
  AppPlan,
  BoundTextReference,
  BuildSecretPlan,
  CommandWarningDescriptor,
  ConfigTranslateSecretReference,
  DeprecationNotice,
  GlobalConfigView,
  LandofileShape,
  LandofileSourceTree,
  RouteUrlPart,
  SchemaNotCredentialAnnotationId,
  SecretFilePlan,
  SecretRef,
  SecretStoreContribution,
  ServiceName,
  ServicePlan,
  TaggedErrorJson,
} from "@lando/sdk/schema";
import { REDACTED, createRedactor, isSecretFieldName } from "@lando/sdk/secrets";
import { makeAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { SchemaAST as AST, Schema } from "effect";
import { normalizeCandidates } from "../src/command-result/structural-redaction-ast.ts";
import { VARIANT_EXCLUDED_FIELDS } from "../src/landofile/variant-path.ts";
import { deriveAuthoringAst } from "../src/schema/landofile-authoring-ast.ts";
import { authoringExpressionSlot } from "../src/schema/landofile-authoring-expression.ts";
import { LANDOFILE_MERGE_DIRECTIVE, isMergeDirectiveMemberAst } from "../src/schema/landofile-directive.ts";
import { SchemaUserNamedKeysAnnotationId } from "../src/schema/user-named-keys.ts";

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
        routes: ["tokens.lndo.site:8080", { hostname: "t.lndo.site", port: 80 }],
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
        routes: ["tokens.lndo.site:8080", { hostname: "t.lndo.site", port: 80 }],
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
    { key: "sync", definition: { service: "db", path: "/data" } },
    { key: "pages", definition: "user/login" },
    { key: "pages", definition: { service: "web", path: "user/login" } },
    { key: "events", definition: ["echo done", { cmd: "echo two" }] },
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

  test.each([
    [
      "password",
      { password: { file: "./db.conf", name: "db" } },
      { password: { file: "./db.conf", name: "db" } },
    ],
    ["content", { db_password: { content: "hunter2" } }, { db_password: { content: REDACTED } }],
    ["ordinary name", { nginx_conf: { content: "listen 80;" } }, { nginx_conf: { content: "listen 80;" } }],
  ])("a config keeps its file and name, and its content follows its name: %s", (_, configs, reads) => {
    expect(mask({ configs })).toEqual({ configs: reads });
  });

  test("a free-form extension still hides everything under a secret name", () => {
    expect(
      mask({ "x-tokens": { note: "hunter2" }, "x-data": { credentials: { github: "hunter2" } } }),
    ).toEqual({ "x-tokens": REDACTED, "x-data": { credentials: REDACTED } });
  });

  test("a plan keeps a secret-looking service readable and masks its environment", () => {
    const plan = makeAppPlanFixture({
      services: {
        [ServiceName.make("auth-token")]: makeServicePlanFixture({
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
    {
      form: "text a directive carries where a service belongs",
      written: { services: { "auth-token": override("hunter2") } },
    },
    { form: "a misspelled section", written: { service: { "auth-token": { command: "hunter2" } } } },
    { form: "a secret's content", written: { secrets: { db_password: { content: "hunter2" } } } },
    {
      form: "text around a reference in a secret's content",
      written: { secrets: { web: { content: "app:hunter2@${secret:DB}" } } },
    },
    {
      form: "content misplaced in a service secret",
      written: { services: { web: { secrets: [{ source: "db_password", content: "hunter2" }] } } },
    },
    {
      form: "content misplaced in a build secret",
      written: { services: { web: { build: { secrets: [{ source: "db_password", bogus: "hunter2" }] } } } },
    },
    {
      form: "a default misplaced in a flag's prompt",
      written: {
        tooling: { a: { flags: { password: { prompt: { message: "Pw?", default: "hunter2" } } } } },
      },
    },
    {
      form: "options misplaced in an argument's prompt",
      written: { tooling: { a: { args: { api_token: { prompt: { options: [{ value: "hunter2" }] } } } } } },
    },
    {
      form: "a key a deprecation notice does not know",
      written: {
        tooling: {
          a: { flags: { password: { deprecated: { since: "1.0.0", note: "Old", default: "hunter2" } } } },
        },
      },
    },
    { form: "a config's content", written: { configs: { db_password: { content: "hunter2" } } } },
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

const reference = { _tag: "SecretRef", reference: "DB" };
const notice = { since: "1.0.0", note: "Use the other", docsUrl: "https://lando.dev", severity: "warn" };
test.each<{ readonly name: string; readonly schema: Schema.Top; readonly known: object }>([
  { name: "SecretRef", schema: SecretRef, known: reference },
  { name: "BoundTextReference", schema: BoundTextReference, known: { reference: "DB", encoding: "raw" } },
  { name: "RouteUrlPart", schema: RouteUrlPart, known: { service: "web", encoding: "raw" } },
  { name: "DeprecationNotice", schema: DeprecationNotice, known: notice },
  {
    name: "SecretStoreContribution",
    schema: SecretStoreContribution,
    known: { id: "vault", module: "./store.ts", schemes: ["vault"], summary: "Vault", deprecated: notice },
  },
  {
    name: "ConfigTranslateSecretReference",
    schema: ConfigTranslateSecretReference,
    known: { disposition: "secret-store", reference: "${secret:DB}" },
  },
  {
    name: "SecretFilePlan",
    schema: SecretFilePlan,
    known: {
      name: "dsn",
      target: "/run/secrets/dsn",
      uid: 0,
      gid: 0,
      mode: 292,
      source: { kind: "value", value: reference },
    },
  },
  {
    name: "BuildSecretPlan",
    schema: BuildSecretPlan,
    known: {
      name: "dsn",
      id: "dsn",
      uid: 0,
      gid: 0,
      mode: 292,
      source: { kind: "file", path: "/app/dsn", relativeTo: "app" },
    },
  },
  {
    name: "BuildSecretPlan from a store",
    schema: BuildSecretPlan,
    known: {
      name: "npm",
      id: "npmrc",
      uid: 0,
      gid: 0,
      mode: 256,
      source: { kind: "value", value: reference },
    },
  },
  {
    name: "CommandWarningDescriptor",
    schema: CommandWarningDescriptor,
    known: {
      summary: "Raised",
      remediation: "Fix it",
      context: { login: "Which login" },
      owner: "@lando/core",
    },
  },
])("$name under a secret name shows the fields it knows and nothing else", ({ schema, known }) => {
  const policy = structuralRedaction(Schema.Struct({ password: schema, tokens: Schema.Array(schema) }));
  const shown = (value: object) =>
    redactValueWithPolicy(createRedactor("secrets"), policy, { password: value, tokens: [value] });
  expect(shown(known)).toEqual({ password: known, tokens: [known] });
  expect(
    JSON.stringify(shown({ ...known, default: "hunter2", options: [{ value: "hunter2" }] })),
  ).not.toContain("hunter2");
});

describe("values directly under a name the user chose", () => {
  const show = (value: unknown) =>
    redactValueWithPolicy(createRedactor("secrets"), structuralRedaction(LandofileSourceTree), value);

  test.each<readonly [string, unknown, unknown]>([
    ["a list of services", { services: { password: ["hunter2"] } }, { services: { password: [REDACTED] } }],
    [
      "a list of versions",
      { services: { web: { globals: { npm_token: ["hunter2"] } } } },
      { services: { web: { globals: { npm_token: [REDACTED] } } } },
    ],
    [
      "a list an override carries",
      encodeLandofileSourceValue({ services: { password: override(["hunter2"]) } }),
      encodeLandofileSourceValue({ services: { password: override([REDACTED]) } }),
    ],
    [
      "an override inside an override",
      encodeLandofileSourceValue({ services: { password: override(override(["hunter2"])) } }),
      { services: { password: { _tag: "LandofileOverride", value: REDACTED } } },
    ],
    [
      "a list inside a list of addresses",
      { services: { web: { extra_hosts: { password: ["10.0.0.5", ["hunter2"]] } } } },
      { services: { web: { extra_hosts: { password: [REDACTED, [REDACTED]] } } } },
    ],
    [
      "a mapping in a list of addresses",
      { services: { web: { extra_hosts: { password: [{ value: "hunter2" }] } } } },
      { services: { web: { extra_hosts: { password: [REDACTED] } } } },
    ],
    [
      "a mapping where a version goes",
      { services: { web: { globals: { npm_token: { value: "hunter2" } } } } },
      { services: { web: { globals: { npm_token: REDACTED } } } },
    ],
    [
      "a number in a list of addresses",
      { services: { web: { extra_hosts: { password: ["10.0.0.5", 78_124_321] } } } },
      { services: { web: { extra_hosts: { password: [REDACTED, REDACTED] } } } },
    ],
  ])("masks %s, which the schema does not take", (_label, written, shown) => {
    expect(show(written)).toEqual(shown);
  });

  test("does not fail on an override that carries itself", () => {
    const loop: Record<string, unknown> = { _tag: "LandofileOverride" };
    loop.value = loop;
    expect(show({ services: { password: loop } })).toEqual({
      services: { password: { _tag: "LandofileOverride", value: "[circular]" } },
    });
  });

  test("keeps a list the schema takes", () => {
    const written = {
      services: { web: { extra_hosts: { "auth-token": ["10.0.0.5"] } } },
      events: { "post-reset-password": ["echo done"] },
    };
    expect(show(written)).toEqual(written);
  });

  test("keeps every known field of an input's deprecation notice and its position", () => {
    const deprecated = { since: "1.0.0", removeIn: "2.0.0", note: "Use --new" };
    const written = {
      tooling: {
        a: { flags: { password: { deprecated } }, args: { password: { order: 1, deprecated } } },
      },
    };
    expect(show(written)).toEqual(written);
  });

  test("masks a number under a secret name, or one that spells a known secret, where the schema takes text", () => {
    const known = createRedactor("secrets", { values: ["78124321"] });
    const document = (named: unknown, registered: unknown) => {
      const variables = { DB_PASSWORD: named, MYSQL_PASS: registered };
      return { services: { web: { environment: variables, build: { args: variables } } } };
    };
    expect(
      redactValueWithPolicy(
        known,
        structuralRedaction(LandofileSourceTree),
        document(80_000_001, 78_124_321),
      ),
    ).toEqual(document(REDACTED, REDACTED));
  });

  test("an authored reference keeps the mark its schema carries", () => {
    const reference = { _tag: "SecretRef", reference: "op://vault/item/key" };
    const authored = deriveAuthoringAst(Schema.Struct({ password: SecretRef }).ast, {
      partial: false,
      slotFor: (kind) => authoringExpressionSlot(kind).ast,
    });
    expect(
      redactValueWithPolicy(createRedactor("secrets"), structuralRedaction(authored), {
        password: reference,
      }),
    ).toMatchObject({ password: { reference: "op://vault/item/key" } });
  });
});

describe("the secrets a service or an image build reads", () => {
  const reference = "${secret:NPM_TOKEN}";
  const vendorToken = `glpat-${"a1B2c".repeat(4)}`;
  const long = { source: "${secret:op://vault/item/key}", target: "npmrc", uid: 1000, mode: "0400" };
  const document = (grant: unknown) => ({
    services: { web: { secrets: [grant], build: { secrets: [grant] } } },
  });
  const show = (value: unknown, schema: Schema.Top = LandofileSourceTree, side?: "type") =>
    redactValueWithPolicy(
      createRedactor("secrets", { values: ["registered-name"] }),
      structuralRedaction(schema, side),
      value,
    );

  test.each<readonly [string, unknown, unknown]>([
    ["a name", "db_password", "db_password"],
    ["a reference", reference, reference],
    ["a long entry with a name", { source: "db_password", mode: 256 }, { source: "db_password", mode: 256 }],
    ["a long entry with a reference", long, long],
    ["text around a reference", `x${reference}hunter2`, REDACTED],
    [
      "a source around a reference",
      { source: `x${reference}hunter2`, mode: 256 },
      { source: REDACTED, mode: 256 },
    ],
    ["text that can be no name", "hunter2 hunter3", REDACTED],
    ["a registered value", "registered-name", REDACTED],
    ["a vendor token", vendorToken, REDACTED],
  ])("%s", (_label, grant, shown) => {
    expect(show(document(grant))).toEqual(document(shown));
  });

  test("a decoded reference is shown, and text beside one is masked", () => {
    const ref = { _tag: "SecretRef", reference: "op://vault/item/key" };
    const part = { reference: "NPM_TOKEN", encoding: "raw" };
    const text = (literal: string) => ({ _tag: "BoundText", parts: [literal, part] });
    for (const side of [undefined, "type"] as const) {
      for (const grant of [
        { source: "db_password" },
        { source: ref },
        { source: ref, target: "npmrc", uid: 1000 },
      ])
        expect(show(document(grant), LandofileShape, side)).toEqual(document(grant));
      expect(show(document({ source: text("hunter2") }), LandofileShape, side)).toEqual(
        document({ source: text(REDACTED) }),
      );
      expect(show(document({ reference: "hunter2" }), LandofileSourceTree, side)).toEqual(document(REDACTED));
      expect(show(document({ ...ref, content: "hunter2" }), LandofileShape, side)).toEqual(
        document(REDACTED),
      );
    }
  });
});

test("a plan shows where a secret comes from and masks the text around a reference", () => {
  const value = (parts: readonly unknown[]) => ({ kind: "value", value: { _tag: "BoundText", parts } });
  const part = { reference: "DB", encoding: "raw" };
  const file = { name: "dsn", uid: 0, gid: 0, mode: 292 };
  const service = (parts: readonly unknown[]) => ({
    secretFiles: [{ ...file, target: "/run/secrets/dsn", source: value(parts) }],
    buildSecrets: [
      { ...file, id: "dsn", source: value(parts) },
      { ...file, id: "npm", source: { kind: "environment", variable: "NPM_TOKEN" } },
    ],
  });
  for (const side of ["encoded", "type"] as const)
    for (const [schema, wrap] of [
      [ServicePlan, (plan: object) => plan],
      [AppPlan, (plan: object) => ({ services: { web: plan } })],
      [Schema.Struct({ plan: AppPlan }), (plan: object) => ({ plan: { services: { web: plan } } })],
    ] as const)
      expect(
        redactValueWithPolicy(
          createRedactor("secrets"),
          structuralRedaction(schema, side),
          wrap(service(["words hunter2 ", part])),
        ),
      ).toEqual(wrap(service([REDACTED, part])));
});

describe("a number that spells a known secret", () => {
  const known = createRedactor("secrets", { values: ["78124321"] });
  const shown = (value: unknown) =>
    redactValueWithPolicy(known, structuralRedaction(LandofileSourceTree), encodeLandofileSourceValue(value));

  test("is masked where the schema takes text, and other numbers stay numbers", () => {
    const service = (secret: unknown) => ({
      environment: { MYSQL_PASS: secret, PORT: 8080 },
      build: { context: ".", args: { MYSQL_PASS: secret, JOBS: 4 } },
    });
    const tooling = (secret: unknown) => ({ a: { cmd: "seed", env: { MYSQL_PASS: secret, JOBS: 4 } } });
    expect(shown({ services: { web: service(78_124_321) }, tooling: tooling(78_124_321) })).toEqual({
      services: { web: service(REDACTED) },
      tooling: tooling(REDACTED),
    });
  });

  test("keeps its type where the schema takes only a number", () => {
    const typed = Schema.Struct({ count: Schema.Number, free: Schema.Union([Schema.Number, Schema.String]) });
    expect(
      redactValueWithPolicy(known, structuralRedaction(typed), { count: 78_124_321, free: 78_124_321 }),
    ).toEqual({ count: 78_124_321, free: REDACTED });
    const authored = { port: 78_124_321 };
    expect(shown({ services: { web: authored } })).toEqual({ services: { web: authored } });
  });
});

// Built from parts, because GitHub refuses a push that holds this format as a literal.
const vendorToken = ["ghp", "Zq7Rk2Vx9Lm4Np8Ts3Wd6Yb1Hc5Jf0Ga7Ue2"].join("_");
const countDocument = (name: string, count: unknown, shownSeed: unknown, token: string) => ({
  services: {
    [name]: {
      image: `registry.example.com/${token}`,
      command: `serve ${token}`,
      environment: { MAX_TOKENS: count, ACCESS_TOKEN: shownSeed },
      build: { context: ".", args: { LANDO_SECRET_SEED_TOKENS: shownSeed, max_tokens: count } },
    },
  },
  tooling: {
    [`reset-${name}`]: {
      cmd: "seed",
      flags: {
        "max-tokens": { description: `How many ${token}`, default: count },
        "token-limit": { default: "unlimited" },
        "github-tokens": { description: token, default: shownSeed },
        dbpassword: { default: shownSeed },
      },
    },
  },
});

test.each([
  ["no number", [], 128_000],
  ["the count", ["128000"], REDACTED],
])("a count under a user-chosen name with %s registered", (_label, values, count) => {
  const known = createRedactor("secrets", { values });
  for (const schema of [LandofileSourceTree, LandofileShape])
    for (const name of ["auth-token", "web"])
      expect(
        redactValueWithPolicy(
          known,
          structuralRedaction(schema),
          countDocument(name, 128_000, 64_000_001, vendorToken),
        ),
      ).toEqual(countDocument(name, count, REDACTED, REDACTED));
});

test("a flag that counts tokens shows no text the schema does not expect there", () => {
  const flags = { "max-tokens": "hunter2", "token-count": { bogus: { password: "hunter2" } } };
  expect(mask({ tooling: { a: { cmd: "seed", flags } } })).toEqual({
    tooling: {
      a: { cmd: "seed", flags: { "max-tokens": REDACTED, "token-count": { bogus: { password: REDACTED } } } },
    },
  });
});

test("a present key a union member forbids rules that member out", () => {
  const schema = Schema.Union([
    Schema.Struct({ path: Schema.optionalKey(Schema.Never), data: Schema.Struct({ token: Schema.String }) }),
    Schema.Struct({
      path: Schema.String,
      data: Schema.Struct({ token: Schema.String.annotate({ [SchemaNotCredentialAnnotationId]: true }) }),
    }),
  ]);
  const shown = (value: object) =>
    redactValueWithPolicy(createRedactor("secrets"), structuralRedaction(schema), value);
  expect(shown({ path: "a", data: { token: "name" } })).toEqual({ path: "a", data: { token: "name" } });
  expect(shown({ data: { token: "hunter2" } })).toEqual({ data: { token: REDACTED } });
});

test("an error keeps the objects in its other fields and masks the secrets inside them", () => {
  const detail = { tokenPath: { file: "./token.txt", password: "hunter2" } };
  const shown = { tokenPath: { file: "./token.txt", password: REDACTED } };
  const error = (fields: object) => ({ _tag: "ExampleError", message: "Failed", ...fields });
  const masked = redactValueWithPolicy(createRedactor("secrets"), structuralRedaction(TaggedErrorJson), {
    ...error(detail),
    additionalErrors: [{ ...error(detail), role: "cleanup" }],
  });
  expect(masked).toEqual({ ...error(shown), additionalErrors: [{ ...error(shown), role: "cleanup" }] });
});

test("no list or mapping carries the mark that a field holds no credential, because there it does nothing", () => {
  const misplaced = new Set<string>();
  const seen = new Set<AST.AST>();
  const walk = (ast: AST.AST, path: string): void => {
    for (const member of normalizeCandidates([ast], "encoded")) {
      if (seen.has(member)) continue;
      seen.add(member);
      if (!AST.isArrays(member) && !AST.isObjects(member)) continue;
      const marks = [member.annotations, AST.resolve(member), member.context?.annotations];
      if (marks.some((annotations) => annotations?.[SchemaNotCredentialAnnotationId] !== undefined))
        misplaced.add(path);
      if (AST.isArrays(member))
        for (const item of [...member.elements, ...member.rest]) walk(item, `${path}[]`);
      else {
        for (const { name, type } of member.propertySignatures) walk(type, `${path}.${String(name)}`);
        for (const { type } of member.indexSignatures) walk(type, `${path}.*`);
      }
    }
  };
  for (const [name, schema] of Object.entries(publicSchemas))
    if (Schema.isSchema(schema)) walk(schema.ast, name);
  expect(seen.size).toBeGreaterThan(1000);
  expect([...misplaced]).toEqual([]);
});

/** Every record of user-chosen names in a schema, as the path to one of its entries; `*` stands for any name. */
const namedRecords = (root: Schema.Top, side: "encoded" | "type") => {
  const found = new Map<string, { readonly path: readonly string[]; readonly fields: readonly string[] }>();
  const seen = new Set<AST.AST>();
  const walk = (ast: AST.AST, path: readonly string[]): void => {
    for (const member of normalizeCandidates([ast], side)) {
      if (seen.has(member)) continue;
      seen.add(member);
      if (AST.isArrays(member))
        for (const item of [...member.elements, ...member.rest]) walk(item, [...path, "0"]);
      if (!AST.isObjects(member)) continue;
      // An override carries the same record; the tests below wrap it themselves.
      const directive = isMergeDirectiveMemberAst(member);
      for (const { name, type } of member.propertySignatures)
        walk(type, directive ? path : [...path, String(name)]);
      for (const { type } of member.indexSignatures) {
        const entry = [...path, "*"];
        if (member.annotations?.[SchemaUserNamedKeysAnnotationId] === true && !found.has(entry.join(".")))
          found.set(entry.join("."), {
            path,
            fields: normalizeCandidates([type], side).flatMap((value) =>
              AST.isObjects(value) && !isMergeDirectiveMemberAst(value)
                ? value.propertySignatures.map(({ name }) => String(name))
                : [],
            ),
          });
        walk(type, entry);
      }
    }
  };
  walk(root.ast, []);
  return found;
};

const LANDOFILE_RECORDS = [
  "commandAliases.custom.*",
  "events.*",
  "networks.*",
  "pages.*",
  "recipe.services.*",
  "remotes.*",
  "services.*",
  "services.*.composer.packages.*",
  "services.*.depends_on.*",
  "services.*.extra_hosts.*",
  "services.*.globals.*",
  "services.*.networks.*",
  "sync.*",
  "tooling.*",
  "volumes.*",
];
const PLAN_RECORDS = [
  "events.*",
  "fileSyncPolicy.services.*",
  "networking.authoredNetworks.0.members.*",
  "networking.perAppBridge.aliases.*",
  "networking.sharedNetworkMembership.aliases.*",
  "services.*",
];
const schemas = [
  { name: "an authored Landofile", schema: LandofileSourceTree, side: "encoded", records: LANDOFILE_RECORDS },
  { name: "a resolved Landofile", schema: LandofileShape, side: "encoded", records: LANDOFILE_RECORDS },
  // Decoding turns the dependency map into a list.
  {
    name: "a resolved Landofile",
    schema: LandofileShape,
    side: "type",
    records: LANDOFILE_RECORDS.filter((path) => path !== "services.*.depends_on.*"),
  },
  { name: "an app plan", schema: AppPlan, side: "encoded", records: PLAN_RECORDS },
  { name: "an app plan", schema: AppPlan, side: "type", records: PLAN_RECORDS },
  {
    name: "config.yml",
    schema: GlobalConfigView,
    side: "encoded",
    records: ["commandAliases.custom.*", "registryMirrors.*"],
  },
] as const;

describe.each(schemas)("renaming a definition in $name ($side)", (entry) => {
  const { schema, side, records } = entry;
  const found = namedRecords(schema, side);
  const policy = structuralRedaction(schema, side);
  const secretNames = ["auth-token", "db-password", "api_key"];

  /** What is shown for one definition, by any name, in the place its record is written. */
  const shown = (
    path: readonly string[],
    name: string,
    value: unknown,
    wrap = (record: unknown) => record,
  ) => {
    const document = path.reduceRight<unknown>(
      (inner, key) => (key === "0" ? [inner] : { [key === "*" ? "parent" : key]: inner }),
      wrap({ [name]: value }),
    );
    const masked = redactValueWithPolicy(
      createRedactor("secrets"),
      policy,
      side === "encoded" ? encodeLandofileSourceValue(document) : document,
    );
    // Every key is checked with the value, so only the renamed one may differ.
    return JSON.stringify(masked).replaceAll(JSON.stringify(name), '"NAME"');
  };

  test("the annotated records are the ones whose keys a user chooses", () => {
    expect([...found.keys()].sort()).toEqual([...records]);
    for (const name of secretNames) expect(isSecretFieldName(name)).toBe(true);
    expect(isSecretFieldName("web")).toBe(false);
  });

  test("never changes what is masked", () => {
    let state = 7;
    const pick = <A>(items: readonly A[]): A => {
      state = (state * 48_271) % 2_147_483_647;
      return items[state % items.length] as A;
    };
    const texts = [
      "hunter2",
      "a b hunter2",
      "password=hunter2",
      "${secret:REF}",
      "lando",
      "DB_PASSWORD=x hunter2",
    ];
    const leaves = [...texts, 80_000_001, 0, true, false, null];
    const loose = [
      "environment",
      "password",
      "api_token",
      "content",
      "source",
      "x-note",
      "x-secret",
      "bogus",
    ];
    const directives = schema === LandofileSourceTree;
    const generate = (fields: readonly string[], depth: number): unknown => {
      const shape = pick(depth === 0 ? ["leaf"] : ["leaf", "object", "object", "list", "directive"]);
      if (shape === "directive" && directives) return pick([reset(), override(generate(fields, depth - 1))]);
      if (shape === "list") return [generate(loose, depth - 1), generate(loose, depth - 1)];
      if (shape === "leaf") return pick(leaves);
      return Object.fromEntries(
        Array.from({ length: 4 }, () => [pick(pick([fields, loose])), generate(loose, depth - 1)] as const),
      );
    };
    /** A value the name itself may judge: text, a number, a list, or a mapping where the schema takes none. */
    const isDirect = (value: unknown, takesMapping: boolean): boolean => {
      const payload = isLandofileOverride(value) ? value.value : value;
      return (
        ["string", "number"].includes(typeof payload) ||
        Array.isArray(payload) ||
        isLandofileOverride(payload) ||
        (!takesMapping && typeof payload === "object" && payload !== null)
      );
    };
    const excluded = new Set<string | undefined>(VARIANT_EXCLUDED_FIELDS);
    let compared = 0;
    let masked = 0;
    for (const { path, fields } of found.values()) {
      const known = fields.length === 0 ? loose : fields;
      const definitions = [
        null,
        true,
        {},
        // One key the schema does not know, one extension, and one wrong type beside each other.
        ...known.map((field) => ({ [field]: "hunter2", bogus: "hunter2", "x-token": { note: "hunter2" } })),
        ...known.map((field) => ({ [field]: [80_000_001, { password: "hunter2" }] })),
        ...Array.from({ length: 200 }, () => generate(known, 4)),
      ].filter((definition) => !isDirect(definition, fields.length > 0));
      const wraps = [
        (record: unknown) => record,
        ...(directives ? [(record: unknown) => override(record)] : []),
      ];
      // A variant holds most of a Landofile again; only the authored schema has them.
      const places = [
        path,
        ...(schema === LandofileSourceTree && !excluded.has(path[0])
          ? [["variants", "0", "config", ...path]]
          : []),
      ];
      for (const definition of definitions)
        for (const wrap of wraps)
          for (const place of places) {
            const ordinary = shown(place, "web", definition, wrap);
            if (ordinary.includes(REDACTED)) masked += 1;
            for (const name of secretNames) {
              expect(shown(place, name, definition, wrap), place.join(".")).toBe(ordinary);
              compared += 1;
            }
          }
    }
    // The only names in config.yml are aliases, which take no mapping.
    const takesMappings = [...found.values()].some(({ fields }) => fields.length > 0);
    expect(compared).toBeGreaterThan(takesMappings ? 400 : 5);
    expect(masked).toBeGreaterThan(takesMappings ? 30 : -1);
  });

  test("a mapping directly under the name is masked where the schema takes none", () => {
    const mappings = [
      { value: "hunter2" },
      { note: "hunter2" },
      { _tag: "Other", note: "hunter2" },
      { value: "a", note: "hunter2" },
      { _tag: "LandofileReset", note: "hunter2" },
      { _tag: "LandofileOverride", value: "a", note: "hunter2" },
      { [LANDOFILE_MERGE_DIRECTIVE]: "reset", note: "hunter2" },
      { [LANDOFILE_MERGE_DIRECTIVE]: "override", value: "a", note: "hunter2" },
    ];
    for (const { path, fields } of found.values()) {
      if (fields.length > 0) continue;
      for (const mapping of mappings)
        for (const written of [mapping, override(mapping), override(override(mapping))])
          expect(shown(path, "auth-token", written), path.join(".")).not.toContain("hunter2");
    }
  });

  test("text directly under the name is shown only where the schema takes text", () => {
    const takesText = [...found.values()].filter(({ path }) =>
      shown(path, "auth-token", "hunter2").includes("hunter2"),
    );
    expect(takesText.map(({ path }) => path.join(".")).sort()).toEqual(
      [
        "commandAliases.custom",
        "pages",
        "recipe.services",
        "services.*.composer.packages",
        "services.*.extra_hosts",
        "services.*.globals",
        ...(side === "encoded" ? ["tooling"] : []),
      ].filter((path) => found.has(`${path}.*`)),
    );
    for (const { path } of found.values())
      expect(shown(path, "auth-token", 80_000_001), path.join(".")).not.toContain("80000001");
  });
});
