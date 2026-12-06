import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sha256Hex } from "@lando/sdk/digest";
import { Effect } from "effect";
import { lintLandofileSnapshot } from "../src/lint.ts";
import { secretLiteralWarnings } from "../src/lint-secret-literals.ts";
import type { SourceDocument } from "../src/provenance.ts";
import { makeTestLandofilePorts, makeTestLandofileStateStore } from "./support.ts";

const CANARY = "canary-secret-value";
const FIRE_KEYS = [
  "STRIPE_SECRET_KEY",
  "TERMINUS_MACHINE_TOKEN",
  "GITHUB_TOKEN",
  "AWS_SECRET_ACCESS_KEY",
  "DB_PASSWORD",
  "AUTH_KEY",
] as const;
const QUIET_KEYS = [
  "STRIPE_PUBLISHABLE_KEY",
  "PUBLIC_KEY",
  "NEXT_PUBLIC_SITE_URL",
  "SSH_KEY",
  "CACHE_KEY",
  "KEY_PREFIX",
  "AWS_ACCESS_KEY_ID",
  "TOKEN_TTL",
  "PASSWORD_MIN_LENGTH",
  "NEXT_PUBLIC_API_TOKEN",
  "VITE_PUBLIC_API_TOKEN",
  "STRIPE_PUBLISHABLE_TOKEN",
] as const;

const serviceEnv = (environment: Record<string, string> | readonly string[]) => ({
  name: "demo",
  services: { web: { environment } },
});

const warningsFor = (input: {
  readonly document: Record<string, unknown>;
  readonly layer?: SourceDocument["layer"];
  readonly form?: SourceDocument["form"];
  readonly content?: string;
  readonly include?: SourceDocument["include"];
}) => {
  const content = input.content ?? "";
  const source: SourceDocument = {
    file: "/app/.lando.yml",
    form: input.form ?? "yaml",
    layer: input.layer ?? "canonical",
    document: input.document,
    content,
    digest: sha256Hex(content),
    ...(input.include === undefined ? {} : { include: input.include }),
  };
  return secretLiteralWarnings([source], input.document);
};

test.each([...FIRE_KEYS])("warns for a committed literal under %s without printing it", (key) => {
  const [finding, ...rest] = warningsFor({ document: serviceEnv({ [key]: CANARY }) });
  expect(rest).toEqual([]);
  expect(finding).toMatchObject({
    rule: "env.committed-secret-literal",
    severity: "warning",
    scopes: ["fragment"],
    path: ["services", "web", "environment", key],
    source: { file: "/app/.lando.yml", layer: "canonical", path: ["services", "web", "environment", key] },
  });
  expect(finding?.message).toContain(key);
  expect(finding?.suggestion).toContain(`\${secret:${key}}`);
  expect(JSON.stringify(finding)).not.toContain(CANARY);
});

test.each([...QUIET_KEYS])("stays quiet for %s", (key) => {
  expect(warningsFor({ document: serviceEnv({ [key]: CANARY }) })).toEqual([]);
});

test.each(["base", "dist", "upstream", "canonical"] as const)("warns in the committed %s layer", (layer) => {
  const findings = warningsFor({ document: serviceEnv({ STRIPE_SECRET_KEY: CANARY }), layer });
  expect(findings.map(({ source }) => source?.layer)).toEqual([layer]);
});

test.each(["local", "user"] as const)("stays quiet in the uncommitted %s layer", (layer) => {
  expect(warningsFor({ document: serviceEnv({ STRIPE_SECRET_KEY: CANARY }), layer })).toEqual([]);
});

test("warns in a Landofile or tooling fragment included from the app tree", () => {
  const document = serviceEnv({ STRIPE_SECRET_KEY: CANARY });
  expect(warningsFor({ document, include: { kind: "landofile", location: "app" } })).toHaveLength(1);
  expect(warningsFor({ document, include: { kind: "tooling", location: "app" } })).toHaveLength(1);
});

test("stays quiet for Compose, user, and remote includes, TypeScript, and rendered templates", () => {
  const document = serviceEnv({ STRIPE_SECRET_KEY: CANARY });
  expect(warningsFor({ document, include: { kind: "compose", location: "app" } })).toEqual([]);
  expect(warningsFor({ document, include: { kind: "landofile", location: "user" } })).toEqual([]);
  expect(warningsFor({ document, include: { kind: "landofile", location: "remote" } })).toEqual([]);
  expect(warningsFor({ document, form: "typescript" })).toEqual([]);
  expect(warningsFor({ document, content: "template: test\n" })).toEqual([]);
});

test("warns at every ${secret:} environment site and nowhere else", () => {
  const findings = warningsFor({
    document: {
      name: "demo",
      services: {
        web: {
          environment: { STRIPE_SECRET_KEY: CANARY },
          creds: { password: CANARY, rootPassword: CANARY },
          labels: { "api.secret": CANARY },
        },
      },
      tooling: {
        deploy: {
          env: { GITHUB_TOKEN: CANARY },
          cmds: [{ env: { TERMINUS_MACHINE_TOKEN: CANARY } }],
          vars: { token: { env: { AUTH_KEY: CANARY } } },
        },
      },
      toolingDefaults: { env: { AWS_SECRET_ACCESS_KEY: CANARY } },
      events: { "post-start": [{ env: { DB_PASSWORD: CANARY } }] },
      hostEvents: { "pre-start": [{ env: { API_TOKEN: CANARY } }] },
    },
  });
  expect(findings.map(({ path }) => path)).toEqual([
    ["services", "web", "environment", "STRIPE_SECRET_KEY"],
    ["tooling", "deploy", "env", "GITHUB_TOKEN"],
    ["tooling", "deploy", "cmds", 0, "env", "TERMINUS_MACHINE_TOKEN"],
    ["tooling", "deploy", "vars", "token", "env", "AUTH_KEY"],
    ["toolingDefaults", "env", "AWS_SECRET_ACCESS_KEY"],
    ["events", "post-start", 0, "env", "DB_PASSWORD"],
  ]);
});

test("warns for list-form entries at every list-capable environment site", () => {
  const findings = warningsFor({
    document: {
      name: "demo",
      tooling: {
        deploy: {
          env: [`GITHUB_TOKEN=${CANARY}`],
          vars: { token: { env: [`AUTH_KEY=${CANARY}`] } },
        },
      },
    },
  });
  expect(findings.map(({ path }) => path)).toEqual([
    ["tooling", "deploy", "env", 0],
    ["tooling", "deploy", "vars", "token", "env", 0],
  ]);
});

test("suggests an env file only where a service can load one", () => {
  const findings = warningsFor({
    document: {
      name: "demo",
      services: { web: { environment: { STRIPE_SECRET_KEY: CANARY } } },
      tooling: { deploy: { env: { GITHUB_TOKEN: CANARY } } },
    },
  });
  expect(findings.map(({ suggestion }) => suggestion?.includes("env file"))).toEqual([true, false]);
});

test("suggests a generic reference when the variable name is not a valid secret id", () => {
  const [finding] = warningsFor({ document: serviceEnv({ "APP:API_TOKEN": CANARY }) });
  expect(finding?.suggestion).toContain("${secret:...}");
  expect(finding?.suggestion).not.toContain("${secret:APP:API_TOKEN}");
});

test.each([
  ["a secret reference", "${secret:STRIPE_SECRET_KEY}"],
  ["an escaped reference", "$${secret:STRIPE_SECRET_KEY}"],
  ["an expression", "{{ env.STRIPE_SECRET_KEY }}"],
  ["an empty value", ""],
  ["a blank value", "   "],
  ["a published default", "lando"],
])("stays quiet for %s", (_label, value) => {
  expect(warningsFor({ document: serviceEnv({ STRIPE_SECRET_KEY: value }) })).toEqual([]);
});

test("stays quiet for a password published as a database identity anywhere in the Landofile", () => {
  expect(warningsFor({ document: serviceEnv({ MYSQL_USER: "app", MYSQL_PASSWORD: "app" }) })).toEqual([]);
  expect(
    warningsFor({
      document: {
        name: "demo",
        services: {
          db: { creds: { user: "drupal", password: "drupal", database: "drupal" } },
          web: { environment: { DB_PASSWORD: "drupal" } },
        },
      },
    }),
  ).toEqual([]);
});

test("warns for a list-form entry by its variable name", () => {
  const findings = warningsFor({ document: serviceEnv([`STRIPE_SECRET_KEY=${CANARY}`]) });
  expect(
    findings.map(({ path, message }) => ({ path, named: message.includes("STRIPE_SECRET_KEY") })),
  ).toEqual([{ path: ["services", "web", "environment", 0], named: true }]);
});

describe("app config lint", () => {
  let root = "";
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "lint-secret-literal-"));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  const write = (file: string, body: string) => writeFile(join(root, file), body);
  const lint = async (userIncludesDir?: string) => {
    const { result } = await Effect.runPromise(
      lintLandofileSnapshot(
        { cwd: root },
        {
          ports: makeTestLandofilePorts(root, userIncludesDir),
          stateStore: makeTestLandofileStateStore(),
          templates: { modules: [] },
        },
      ),
    );
    return {
      valid: result.valid,
      findings: result.violations.filter(({ rule }) => rule === "env.committed-secret-literal"),
      serialized: JSON.stringify(result),
    };
  };
  const landofile = (environment: string) =>
    `name: secret-lint\nservices:\n  web:\n    type: compose\n    image: alpine\n    home: false\n${environment}`;

  test("reports the committed file and line without failing lint or printing the value", async () => {
    await write(".lando.yml", landofile(`    environment:\n      STRIPE_SECRET_KEY: ${CANARY}\n`));
    const { valid, findings, serialized } = await lint();
    expect(valid).toBe(true);
    expect(findings).toEqual([
      expect.objectContaining({
        severity: "warning",
        path: ["services", "web", "environment", "STRIPE_SECRET_KEY"],
        source: {
          file: join(root, ".lando.yml"),
          layer: "canonical",
          path: ["services", "web", "environment", "STRIPE_SECRET_KEY"],
        },
        line: 8,
        column: 7,
      }),
    ]);
    expect(serialized).not.toContain(CANARY);
  });

  test("still reports a committed literal that .lando.local.yml overrides", async () => {
    await write(".lando.yml", landofile(`    environment:\n      STRIPE_SECRET_KEY: ${CANARY}\n`));
    await write(
      ".lando.local.yml",
      "services:\n  web:\n    environment:\n      STRIPE_SECRET_KEY: '${secret:STRIPE_SECRET_KEY}'\n",
    );
    const { findings } = await lint();
    expect(findings.map(({ source }) => source)).toEqual([
      {
        file: join(root, ".lando.yml"),
        layer: "canonical",
        path: ["services", "web", "environment", "STRIPE_SECRET_KEY"],
      },
    ]);
  });

  test("reports each committed file that holds a literal", async () => {
    await write(".lando.base.yml", `services:\n  web:\n    environment:\n      GITHUB_TOKEN: ${CANARY}\n`);
    await write(".lando.yml", landofile(`    environment:\n      GITHUB_TOKEN: ${CANARY}-override\n`));
    const { findings } = await lint();
    expect(findings.map(({ source }) => source?.layer)).toEqual(["base", "canonical"]);
  });

  test("stays quiet for literals only in .lando.local.yml, env files, and creds", async () => {
    await write(
      ".lando.yml",
      landofile(`    env_file: secrets.env\n    creds:\n      user: app\n      password: ${CANARY}\n`),
    );
    await write("secrets.env", `STRIPE_SECRET_KEY=${CANARY}\n`);
    await write(".lando.local.yml", `services:\n  web:\n    environment:\n      GITHUB_TOKEN: ${CANARY}\n`);
    const { valid, findings } = await lint();
    expect(valid).toBe(true);
    expect(findings).toEqual([]);
  });

  test("reports a literal in a local include and in a tooling include", async () => {
    await write(
      ".lando.yml",
      "name: secret-lint\nincludes:\n  - ./services.yml\n  - source: ./more-tools.yml\n    kind: tooling\n    namespace: more\ntoolingIncludes:\n  ops:\n    file: ./tools.yml\nservices:\n  web:\n    type: compose\n    image: alpine\n    home: false\n",
    );
    await write("services.yml", `services:\n  web:\n    environment:\n      STRIPE_SECRET_KEY: ${CANARY}\n`);
    await write(
      "tools.yml",
      `tooling:\n  deploy:\n    cmd: echo deploy\n    env:\n      GITHUB_TOKEN: ${CANARY}\n`,
    );
    await write(
      "more-tools.yml",
      `tooling:\n  ship:\n    cmd: echo ship\n    env:\n      API_TOKEN: ${CANARY}\n`,
    );
    const { findings } = await lint();
    expect(
      findings.map(({ source }) => (source !== undefined && "file" in source ? source.file : "")).sort(),
    ).toEqual([join(root, "more-tools.yml"), join(root, "services.yml"), join(root, "tools.yml")]);
  });

  test("stays quiet for a profile from the user includes directory", async () => {
    const profiles = join(root, "profiles");
    await mkdir(profiles);
    await writeFile(
      join(profiles, "corp.yml"),
      `services:\n  web:\n    environment:\n      API_TOKEN: ${CANARY}\n`,
    );
    await write(
      ".lando.yml",
      landofile("").replace("name: secret-lint\n", "name: secret-lint\nincludes:\n  - user:corp.yml\n"),
    );
    const { findings } = await lint(profiles);
    expect(findings).toEqual([]);
  });

  test("stays quiet for an included Docker Compose file", async () => {
    await write(
      ".lando.yml",
      "name: secret-lint\nincludes:\n  - source: ./compose.yaml\n    kind: compose\nservices:\n  web:\n    type: compose\n    image: alpine\n    home: false\n",
    );
    await write(
      "compose.yaml",
      `services:\n  postgres:\n    image: postgres:16-alpine\n    environment:\n      POSTGRES_PASSWORD: ${CANARY}\n`,
    );
    const { valid, findings } = await lint();
    expect(valid).toBe(true);
    expect(findings).toEqual([]);
  });

  test("reports a literal when an include fails to load", async () => {
    await write(
      ".lando.yml",
      landofile(`    environment:\n      STRIPE_SECRET_KEY: ${CANARY}\n`).replace(
        "name: secret-lint\n",
        "name: secret-lint\nincludes: [./claims-name.yml]\n",
      ),
    );
    await write("claims-name.yml", "name: not-allowed\n");
    const { valid, findings } = await lint();
    expect(valid).toBe(false);
    expect(findings.map(({ path }) => path)).toEqual([
      ["services", "web", "environment", "STRIPE_SECRET_KEY"],
    ]);
  });

  test("reports a literal when another part of the Landofile is invalid", async () => {
    await write(
      ".lando.yml",
      landofile(`    imagee: typo\n    environment:\n      STRIPE_SECRET_KEY: ${CANARY}\n`),
    );
    const { valid, findings } = await lint();
    expect(valid).toBe(false);
    expect(findings).toHaveLength(1);
  });
});
