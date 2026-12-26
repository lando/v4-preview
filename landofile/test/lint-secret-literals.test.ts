import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { lintLandofileSnapshot } from "../src/lint.ts";
import { secretLiteralFiles, secretLiteralWarnings } from "../src/lint-secret-literals.ts";
import type { GitFileState, LandofileRuntimePorts } from "../src/ports.ts";
import type { SourceDocument } from "../src/provenance.ts";
import { landofileSourceDigest } from "../src/source-file.ts";
import { makeTestLandofilePorts, makeTestLandofileStateStore } from "./support.ts";
import { approvedTypeScriptFixture } from "./typescript-approval-fixture.ts";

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

const serviceEnv = (environment: Record<string, string | number> | readonly string[]) => ({
  name: "demo",
  services: { web: { environment } },
});

const warningsFor = (input: {
  readonly document: Record<string, unknown>;
  readonly layer?: SourceDocument["layer"];
  readonly form?: SourceDocument["form"];
  readonly content?: string;
  readonly include?: SourceDocument["include"];
  readonly git?: GitFileState | undefined;
  readonly hostsComplete?: boolean;
}) => {
  const content = input.content ?? "";
  const file = input.layer === "local" ? "/app/.lando.local.yml" : "/app/.lando.yml";
  const source: SourceDocument = {
    file,
    form: input.form ?? "yaml",
    layer: input.layer ?? "canonical",
    document: input.document,
    content,
    digest: landofileSourceDigest(new TextEncoder().encode(content)),
    ...(input.include === undefined ? {} : { include: input.include }),
  };
  const states = new Map<string, GitFileState>(input.git === undefined ? [] : [[file, input.git]]);
  return secretLiteralWarnings(
    secretLiteralFiles([source], input.document, input.hostsComplete ?? true),
    states,
    "/app",
  );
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

test("warns for a URL that carries a password to a host outside the app", () => {
  const findings = warningsFor({
    document: serviceEnv({ DATABASE_URL: `postgres://app:${CANARY}@db.example.com:5432/app` }),
  });
  expect(findings.map(({ path, reason }) => ({ path, reason }))).toEqual([
    { path: ["services", "web", "environment", "DATABASE_URL"], reason: "committed-file" },
  ]);
  expect(findings[0]?.message).toContain("DATABASE_URL holds a URL with a password");
  expect(findings[0]?.suggestion).toContain("Replace the password in the URL with a ${secret:...} reference");
  expect(JSON.stringify(findings)).not.toContain(CANARY);
});

test.each(["p#ss", "p/ss", "p?ss", "p@ss"])(
  "warns for an unescaped URL password with a reserved character: %s",
  (password) => {
    const findings = warningsFor({
      document: serviceEnv({ DATABASE_URL: `postgres://app:${password}${CANARY}@db.example.com/app` }),
    });
    expect(findings.map(({ path }) => path.at(-1))).toEqual(["DATABASE_URL"]);
    expect(JSON.stringify(findings)).not.toContain(CANARY);
  },
);

test("stays quiet for an unescaped URL password that only reaches an app service", () => {
  const document = {
    name: "demo",
    services: {
      database: {},
      web: { environment: { DATABASE_URL: `mysql://app:p#ss${CANARY}@database:3306/app` } },
    },
  };
  expect(warningsFor({ document })).toEqual([]);
});

test.each([
  ["an app service", `mysql://app:${CANARY}@database/app`],
  ["a service network alias", `mysql://app:${CANARY}@db.alias/app`],
  ["localhost", `postgres://app:${CANARY}@localhost:5432/app`],
  ["a loopback address", `postgres://app:${CANARY}@127.0.0.1/app`],
  ["another loopback address", `postgres://app:${CANARY}@127.1.2.3/app`],
  ["the IPv6 loopback address", `postgres://app:${CANARY}@[::1]/app`],
  ["a host gateway", `postgres://app:${CANARY}@host.containers.internal/app`],
  ["the router domain", `https://admin:${CANARY}@app.lndo.site/`],
])("stays quiet for a URL password that only reaches %s", (_label, url) => {
  const document = {
    name: "demo",
    services: {
      database: { type: "mariadb:11.4", hostnames: ["db.alias"] },
      web: { environment: { DATABASE_URL: url, DATABASE_SECRET: url } },
    },
  };
  expect(warningsFor({ document })).toEqual([]);
});

test("stays quiet for a URL without a password or with a published default password", () => {
  expect(
    warningsFor({
      document: serviceEnv({
        API_URL: "https://api.example.com/v1",
        MYSQL_URL: "mysql://lando:lando@db.example.com/x",
      }),
    }),
  ).toEqual([]);
});

test.each(["PUBLIC_DATABASE_URL", "KC_BOOTSTRAP_ADMIN_URL", "DB_PASSWORD"])(
  "judges a URL credential by its host even under the name %s",
  (name) => {
    const findings = warningsFor({
      document: serviceEnv({ [name]: `postgres://app:${CANARY}@db.example.com/app` }),
    });
    expect(findings.map(({ message }) => message)).toEqual([
      `${name} holds a URL with a password, written as a literal in a committed Landofile.`,
    ]);
  },
);

const VENDOR_BODY =
  "0123456789abcdefghijABCDEFGHIJ0123456789abcdefghijABCDEFGHIJ0123456789abcdefghijABCDEFGHIJ012345";

test.each([
  ["STRIPE", "a Stripe API key", `sk_live_${VENDOR_BODY.slice(0, 24)}`],
  ["RESTRICTED", "a Stripe API key", `rk_test_${VENDOR_BODY.slice(0, 24)}`],
  ["ORG", "a Stripe API key", `sk_org_live_${VENDOR_BODY.slice(0, 24)}`],
  ["ORG_TEST", "a Stripe API key", `sk_org_test_${VENDOR_BODY.slice(0, 24)}`],
  ["NOTIFY", "a Slack token", `xoxb-123456789012-${VENDOR_BODY.slice(0, 24)}`],
  ["SOCKET", "a Slack token", `xapp-1-A0123456789-1234567890123-${VENDOR_BODY.slice(0, 64)}`],
  ["SOCKET_ROTATED", "a Slack token", `xoxe.xapp-1-${VENDOR_BODY.slice(0, 80)}`],
  ["USER_ROTATED", "a Slack token", `xoxe.xoxp-1-${VENDOR_BODY.slice(0, 80)}`],
  ["WORKFLOW", "a Slack token", `xwfp-${VENDOR_BODY.slice(0, 40)}`],
  ["NEXT_PUBLIC_REPO", "a GitHub token", `ghp_${VENDOR_BODY.slice(0, 36)}`],
  ["OAUTH_APP", "a GitHub token", `gho_${VENDOR_BODY.slice(0, 36)}`],
  ["REFRESHER", "a GitHub token", `ghr_${VENDOR_BODY.slice(0, 36)}`],
  ["APP_USER", "a GitHub token", `ghu_${VENDOR_BODY.slice(0, 36)}`],
  [
    "CI_JOB",
    "a GitHub token",
    `ghs_1234567_eyJhbGciOiJFUzI1NiJ9.eyJpc3MiOiJnaXRodWIifQ.${VENDOR_BODY.slice(0, 43)}`,
  ],
  ["CLONE_URL", "a GitHub token", `https://github_pat_${VENDOR_BODY.slice(0, 82)}@github.com/org/repo`],
  ["ASSISTANT", "an Anthropic API key", `sk-ant-api03-${VENDOR_BODY.slice(0, 93)}AA`],
  ["MODEL", "an OpenAI API key", `sk-proj-${VENDOR_BODY.slice(0, 74)}`],
  ["MODEL_SERVICE", "an OpenAI API key", `sk-svcacct-${VENDOR_BODY.slice(0, 74)}`],
  ["MODEL_ADMIN", "an OpenAI API key", `sk-admin-${VENDOR_BODY.slice(0, 74)}`],
  ["LEGACY_MODEL", "an OpenAI API key", `sk-${VENDOR_BODY.slice(0, 20)}T3BlbkFJ${VENDOR_BODY.slice(0, 20)}`],
  ["MAPS", "a Google API key", `AIza${VENDOR_BODY.slice(0, 35)}`],
  ["MAILER", "a SendGrid API key", `SG.${VENDOR_BODY.slice(0, 22)}.${VENDOR_BODY.slice(0, 43)}`],
  ["PACKAGES", "a PyPI token", `pypi-AgEIcHlwaS5vcmc${VENDOR_BODY.slice(0, 60)}`],
  ["REGISTRY", "an npm token", `npm_${VENDOR_BODY.slice(0, 36)}`],
  ...["shpat_", "shpca_", "shppa_", "shpss_"].map((prefix) => [
    "SHOP",
    "a Shopify token",
    `${prefix}${"0123456789abcdef".repeat(2)}`,
  ]),
  ...["pat", "dt", "rt", "rtr", "ptt", "oas", "ft", "imt", "agent", "soat", "ffct", "wt", "jsrt", "hcat"].map(
    (kind) => ["PROJECT", "a GitLab token", `gl${kind}-${VENDOR_BODY.slice(0, 50)}`],
  ),
  ["JOB", "a GitLab token", `glcbt-64_${VENDOR_BODY.slice(0, 20)}`],
])("warns under the neutral name %s about %s without printing it: %s", (name, held, value) => {
  const findings = warningsFor({ document: serviceEnv({ [name]: value }) });
  expect(findings.map(({ message }) => message)).toEqual([
    `${name} holds ${held} written as a literal in a committed Landofile.`,
  ]);
  expect(JSON.stringify(findings)).not.toContain("0123456789abcdef");
});

test.each([
  `ghp_${"x".repeat(36)}`,
  `AIza${"x".repeat(35)}`,
  `SG.${"x".repeat(22)}.${"x".repeat(43)}`,
  `github_pat_${"X".repeat(22)}_${"X".repeat(59)}`,
  `xoxb-123456789012-123456789012-${"x".repeat(24)}`,
  `pypi-AgEIcHlwaS5vcmc${"x".repeat(60)}`,
  `sk-ant-api03-${"x".repeat(95)}`,
  "glpat-your-personal-access-token",
  "sk-proj-replace-this-with-the-key-of-your-own-project",
  "sk-ant-api03-replace-this-with-the-key-of-your-account",
  "sk_live_...",
  "xoxb-your-token-here",
  "sk_test_example",
  "AKIAIOSFODNN7EXAMPLE",
])("stays quiet for a placeholder or an identifier under a neutral name: %s", (value) => {
  expect(warningsFor({ document: serviceEnv({ NOTIFY: value }) })).toEqual([]);
});

test("suggests no env file for creds, which an env file cannot supply", () => {
  const [finding] = warningsFor({
    document: { name: "demo", services: { db: { creds: { password: `ghp_${VENDOR_BODY.slice(0, 36)}` } } } },
  });
  expect(finding?.suggestion).toContain(".lando.local.yml.");
  expect(finding?.suggestion).not.toContain("env file");
});

test("does not guess a URL host is external when a failed load may have dropped services", () => {
  const document = serviceEnv({
    DATABASE_URL: `postgres://app:${CANARY}@ghost/app`,
    STRIPE_SECRET_KEY: CANARY,
  });
  expect(warningsFor({ document, hostsComplete: false }).map(({ path }) => path.at(-1))).toEqual([
    "STRIPE_SECRET_KEY",
  ]);
});

test.each(["KC_BOOTSTRAP_ADMIN_PASSWORD", "MONGO_INITDB_ROOT_PASSWORD", "DOCKER_INFLUXDB_INIT_PASSWORD"])(
  "stays quiet for the container bootstrap credential %s in a service environment",
  (name) => {
    expect(warningsFor({ document: serviceEnv({ [name]: CANARY }) })).toEqual([]);
  },
);

test("warns for a bootstrap-named credential outside a service environment", () => {
  const findings = warningsFor({
    document: { name: "demo", tooling: { seed: { env: { BOOTSTRAP_TOKEN: CANARY } } } },
  });
  expect(findings.map(({ path }) => path)).toEqual([["tooling", "seed", "env", "BOOTSTRAP_TOKEN"]]);
});

describe("git file state", () => {
  const committed = serviceEnv({ STRIPE_SECRET_KEY: CANARY });

  test("stays quiet for a committed layer git ignores", () => {
    expect(warningsFor({ document: committed, git: "ignored" })).toEqual([]);
  });

  test.each(["tracked", "untracked", undefined] as const)(
    "reports a committed layer whose git state is %s, with rotation advice",
    (git) => {
      const [finding, ...rest] = warningsFor({ document: committed, git });
      expect(rest).toEqual([]);
      expect(finding?.reason).toBe("committed-file");
      expect(finding?.suggestion).toContain("If you committed a real credential, rotate it");
    },
  );

  test.each([undefined, "ignored" as const])("stays quiet for a local layer when git state is %s", (git) => {
    expect(warningsFor({ document: committed, layer: "local", git })).toEqual([]);
  });

  test("reports a local layer git does not ignore once, naming its credentials", () => {
    const findings = warningsFor({
      document: serviceEnv({ STRIPE_SECRET_KEY: CANARY, GITHUB_TOKEN: CANARY, API_TOKEN: CANARY }),
      layer: "local",
      git: "untracked",
    });
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({
      reason: "local-file-not-ignored",
      path: ["services", "web", "environment", "STRIPE_SECRET_KEY"],
      message:
        ".lando.local.yml holds STRIPE_SECRET_KEY, GITHUB_TOKEN, and API_TOKEN as literals, and git does not ignore the file.",
    });
    expect(findings[0]?.suggestion).toStartWith("Add .lando.local.yml to .gitignore");
    expect(findings[0]?.suggestion).toContain("If you committed a real credential, rotate it");
  });

  test("quotes a tracked local include path that a shell would split", () => {
    const source: SourceDocument = {
      file: "/app/local config/it's.yml",
      form: "yaml",
      layer: "local",
      document: committed,
      content: "",
      digest: landofileSourceDigest(new Uint8Array()),
      include: { kind: "landofile", location: "app" },
    };
    const [finding] = secretLiteralWarnings(
      secretLiteralFiles([source], committed, true),
      new Map([[source.file, "tracked"]]),
      "/app",
    );
    expect(finding?.suggestion).toStartWith(`Run git rm --cached 'local config/it'\\''s.yml', then add`);
  });

  test("tells how to untrack a local layer git tracks", () => {
    const [finding, ...rest] = warningsFor({ document: committed, layer: "local", git: "tracked" });
    expect(rest).toEqual([]);
    expect(finding?.reason).toBe("local-file-tracked");
    expect(finding?.suggestion).toStartWith(
      "Run git rm --cached .lando.local.yml, then add .lando.local.yml to .gitignore.",
    );
    expect(finding?.suggestion).toContain("rotate it");
  });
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
  const lint = async (userIncludesDir?: string, gitFileStates?: LandofileRuntimePorts["gitFileStates"]) => {
    const { result } = await Effect.runPromise(
      lintLandofileSnapshot(
        { cwd: root },
        {
          ports: {
            ...makeTestLandofilePorts(root, userIncludesDir),
            ...(gitFileStates === undefined ? {} : { gitFileStates }),
          },
          stateStore: makeTestLandofileStateStore(),
          templates: { modules: [] },
        },
      ).pipe(Effect.provide(approvedTypeScriptFixture(root))),
    );
    return {
      valid: result.valid,
      violations: result.violations,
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
      "name: secret-lint\nincludes:\n  - ./services.yml\n  - source: ./more-tools.yml\n    kind: tooling\n    namespace: more\n  - source: ./tools.yml\n    kind: tooling\n    namespace: ops\nservices:\n  web:\n    type: compose\n    image: alpine\n    home: false\n",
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

  test("checks credential files and overrides in one Git query, preferring the credential warning per file", async () => {
    await write(".lando.yml", landofile(`    environment:\n      STRIPE_SECRET_KEY: ${CANARY}\n`));
    await write(".lando.local.yml", `services:\n  web:\n    environment:\n      GITHUB_TOKEN: ${CANARY}\n`);
    await write(".lando.user.ts", "export default { name: 'my-app' };\n");
    await write(".lando.dist.yml", "services:\n  web:\n    environment:\n      APP_ENV: dev\n");
    const asked: (readonly [string, readonly string[]])[] = [];
    const { valid, findings, violations, serialized } = await lint(undefined, (gitRoot, files) => {
      asked.push([gitRoot, [...files].sort()]);
      return Effect.succeed(new Map<string, GitFileState>(files.map((file) => [file, "tracked"])));
    });
    expect(asked).toEqual([
      [root, [join(root, ".lando.local.yml"), join(root, ".lando.user.ts"), join(root, ".lando.yml")]],
    ]);
    expect(valid).toBe(true);
    expect(findings.map(({ reason }) => reason).sort()).toEqual(["committed-file", "local-file-tracked"]);
    expect(violations).toHaveLength(3);
    expect(violations).toContainEqual(
      expect.objectContaining({
        rule: "landofile.local-override-git",
        reason: "local-file-tracked",
        severity: "warning",
        scopes: ["fragment"],
        source: { file: join(root, ".lando.user.ts"), layer: "user", path: [] },
      }),
    );
    expect(serialized).not.toContain(CANARY);
  });

  test("a parse error does not hide a tracked override", async () => {
    const file = join(root, ".lando.user.yml");
    await write(".lando.yml", "name: demo\n");
    await write(".lando.user.yml", "bad: [\n");
    const result = await lint(undefined, () =>
      Effect.succeed(new Map<string, GitFileState>([[file, "tracked"]])),
    );
    expect(result.valid).toBe(false);
    expect(result.violations).toContainEqual(
      expect.objectContaining({
        rule: "landofile.local-override-git",
        reason: "local-file-tracked",
        source: { file, layer: "user", path: [] },
      }),
    );
  });

  test("ignored and unknown overrides stay quiet", async () => {
    await write(".lando.yml", "name: demo\n");
    await write(".lando.local.ts", "export default {};\n");
    await write(".lando.user.yml", "name: my-app\n");
    const result = await lint(undefined, () =>
      Effect.succeed(new Map<string, GitFileState>([[join(root, ".lando.local.ts"), "ignored"]])),
    );
    expect(result.violations).toEqual([]);
  });

  test("does not ask Git without overrides or literal credential candidates", async () => {
    await write(".lando.yml", landofile("    environment:\n      APP_ENV: dev\n"));
    let calls = 0;
    await lint(undefined, () => {
      calls += 1;
      return Effect.succeed(new Map());
    });
    expect(calls).toBe(0);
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

  test("reports a named literal but no URL host guess when an include fails to load", async () => {
    await write(
      ".lando.yml",
      landofile(
        `    environment:\n      STRIPE_SECRET_KEY: ${CANARY}\n      DATABASE_URL: postgres://app:${CANARY}@cache/app\n`,
      ).replace("name: secret-lint\n", "name: secret-lint\nincludes: [./claims-name.yml]\n"),
    );
    await write("claims-name.yml", "name: not-allowed\nservices:\n  cache:\n    type: redis\n");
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

test("does not call a count of tokens secret-named", () => {
  const environment = {
    MAX_TOKENS: 128000,
    TOKEN_LIMIT: "4096",
    ACCESS_TOKEN: "128001",
    LANDO_SECRET_TOKENS: 7654321,
  };
  expect(warningsFor({ document: serviceEnv(environment) }).map(({ path }) => path.at(-1))).toEqual([
    "ACCESS_TOKEN",
    "LANDO_SECRET_TOKENS",
  ]);
});
