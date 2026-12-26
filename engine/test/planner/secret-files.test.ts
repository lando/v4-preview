import { describe, expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { type AppPlan, type SecretFilePlan, ServiceName } from "@lando/sdk/schema";
import { emitYamlDocument } from "@lando/sdk/yaml";
import { DEFINITIONS, expectRefusal, web, withApp } from "./secret-app-fixture.ts";

const filesOf = (plan: AppPlan, service: string): readonly SecretFilePlan[] | undefined =>
  plan.services[ServiceName.make(service)]?.secretFiles;

describe("secret files in a plan", () => {
  test("name each source without reading it, with Compose's defaults", () =>
    withApp(`${DEFINITIONS}${web("secrets: [api_key, dsn, cert, token]")}`, async ({ root, plan, lint }) => {
      const defaults = { uid: 0, gid: 0, mode: 0o444 };
      expect(filesOf(await plan(), "web")).toEqual([
        {
          ...defaults,
          name: "api_key",
          target: "/run/secrets/api_key",
          source: { kind: "value", value: { _tag: "SecretRef", reference: "API_KEY" } },
        },
        {
          ...defaults,
          name: "cert",
          target: "/run/secrets/cert",
          source: { kind: "file", path: join(root, "missing/cert.pem"), relativeTo: "app" },
        },
        {
          ...defaults,
          name: "dsn",
          target: "/run/secrets/dsn",
          source: {
            kind: "value",
            value: {
              _tag: "BoundText",
              parts: ["postgres://app:", { reference: "DB_PASSWORD", encoding: "raw" }, "@db/app"],
            },
          },
        },
        {
          ...defaults,
          name: "token",
          target: "/run/secrets/token",
          source: { kind: "environment", variable: "LANDO_TEST_UNSET_TOKEN" },
        },
      ] as never);
      expect((await lint()).valid).toBe(true);
    }));

  test.each([
    ["target: nested/key", { target: "/run/secrets/nested/key" }],
    ["target: /etc/app/key", { target: "/etc/app/key" }],
    ["uid: 33", { uid: 33 }],
    ["uid: 1126400123", { uid: 1_126_400_123 }],
    ['uid: "33"', { uid: 33 }],
    ['gid: "1000"', { gid: 1000 }],
    ["mode: 0400", { mode: 0o400 }],
    ['mode: "0400"', { mode: 0o400 }],
  ])("grant `%s` is planned", (option, expected) =>
    withApp(`${DEFINITIONS}${web(`secrets:\n  - source: api_key\n    ${option}`)}`, async ({ plan }) => {
      expect(filesOf(await plan(), "web")).toMatchObject([expected]);
    }),
  );

  test("take a reference where the secret is used, and plan what a top-level secret would", async () => {
    const planned = async (yaml: string) => {
      let files: readonly SecretFilePlan[] | undefined;
      await withApp(yaml, async ({ plan, lint }) => {
        files = filesOf(await plan(), "web");
        expect((await lint()).violations).toEqual([]);
      });
      return files;
    };
    const inline = await planned(
      web(`secrets:
  - '\${secret:STRIPE_KEY}'
  - source: '\${secret:API_KEY}'
    target: /etc/app/key
    mode: 0400`),
    );
    expect(inline).toHaveLength(2);
    expect(inline).toEqual(
      await planned(`secrets:
  STRIPE_KEY:
    content: '\${secret:STRIPE_KEY}'
  API_KEY:
    content: '\${secret:API_KEY}'
${web(`secrets:
  - STRIPE_KEY
  - source: API_KEY
    target: /etc/app/key
    mode: 0400`)}`),
    );
  });

  test.each([
    ["npm-token", "/run/secrets/npm-token", "npm-token"],
    ["/etc/app/token", "/etc/app/token", "token"],
    ["/etc/deploy keys/my key", "/etc/deploy keys/my key", "my-key"],
    ["/etc/app/ключ", "/etc/app/ключ", "secret"],
  ])("name a reference that is no file name after its target %s", (target, path, name) =>
    withApp(
      web(`secrets:\n  - source: '\${secret:op://team/npm/token}'\n    target: ${target}`),
      async ({ plan }) => {
        expect(filesOf(await plan(), "web")).toMatchObject([
          {
            name,
            target: path,
            source: { kind: "value", value: { _tag: "SecretRef", reference: "op://team/npm/token" } },
          },
        ]);
      },
    ),
  );

  test.each([
    [
      { source: "op://vault/item/field", target: "/etc/app/key", mode: 0o400 },
      { target: "/etc/app/key", mode: 0o400 },
    ],
    [
      { source: "op://vault/item/field", uid: 33 },
      { target: "/run/secrets/item-field", uid: 33 },
    ],
    [
      { source: "${secret:op://vault/item/field}", uid: 33 },
      { target: "/run/secrets/item-field", uid: 33 },
    ],
    [
      { source: "NPM_TOKEN", target: "npm", gid: 33 },
      { target: "/run/secrets/npm", gid: 33 },
    ],
    [
      { source: "${secret:op://vault/item/field}", target: "/data/config/key", uid: 33 },
      { target: "/run/secrets/key", uid: 33 },
    ],
  ])("the advice for the entry %j keeps what the entry says", (entry, expected) => {
    const yaml = (grant: object) =>
      web(
        `storage: [/data]\nsecrets:\n  - ${Object.entries(grant)
          .map(([key, value]) => `${key}: ${JSON.stringify(value)}`)
          .join("\n    ")}`,
      );
    return withApp(yaml(entry), async ({ lint }) => {
      const suggestion = (await lint()).violations[0]?.suggestion ?? "";
      const source = /source to '([^']+)'/u.exec(suggestion)?.[1] ?? entry.source;
      const target = /target(?: to|:) ([\w/-]+)/u.exec(suggestion)?.[1];
      const fixed = { ...entry, source, ...(target === undefined ? {} : { target }) };
      expect(Object.keys(fixed), suggestion).toEqual(expect.arrayContaining(Object.keys(entry)));
      await withApp(yaml(fixed), async ({ plan }) => {
        expect(filesOf(await plan(), "web"), suggestion).toMatchObject([expected]);
      });
      expect(suggestion).not.toContain("an entry with");
    });
  });

  test("read an expression that names a store reference as that reference", async () => {
    const planned = async (one: string, other: string) => {
      let files: readonly SecretFilePlan[] | undefined;
      await withApp(
        web(`secrets:\n  - '${one}'\n  - source: '${other}'\n    target: npm`),
        async ({ plan }) => {
          files = filesOf(await plan(), "web");
        },
      );
      return files;
    };
    const inline = await planned("${secret:API_KEY}", "${secret:op://team/npm/token}");
    expect(inline).toHaveLength(2);
    expect(await planned("{{ secrets.API_KEY }}", '{{ secrets["op://team/npm/token"] }}')).toEqual(inline);
  });

  test("replace a lower layer's whole list, inline references included", () =>
    withApp(`${DEFINITIONS}${web("secrets:\n  - '${secret:STRIPE_KEY}'")}`, async ({ root, plan }) => {
      await writeFile(join(root, ".lando.local.yml"), "services:\n  web:\n    secrets:\n      - token\n");
      expect(filesOf(await plan(), "web")?.map(({ name }) => name)).toEqual(["token"]);
    }));

  test("reach the jobs and services Lando derives from the service that asked", () =>
    withApp(
      `${DEFINITIONS}services:
  web:
    type: lando
    image: alpine:3.22
    secrets: [api_key]
    build:
      prepare: ['cat /run/secrets/api_key']
  db:
    type: lando
    image: alpine:3.22
`,
      async ({ plan }) => {
        const planned = await plan();
        expect(filesOf(planned, "web-prepare")).toEqual(filesOf(planned, "web"));
        expect(filesOf(planned, "web")).toHaveLength(1);
        expect(filesOf(planned, "db")).toBeUndefined();
      },
    ));

  test("reach a worker cloned with from", () =>
    withApp(
      `${DEFINITIONS}services:
  web:
    type: lando
    image: alpine:3.22
    secrets: ['\${secret:API_KEY}']
  worker:
    from: web
    command: sleep 1000
`,
      async ({ plan }) => {
        const planned = await plan();
        expect(filesOf(planned, "worker")).toEqual(filesOf(planned, "web"));
        expect(filesOf(planned, "worker")).toHaveLength(1);
      },
    ));

  test("reach a schedule sidecar and the job that builds a dependency environment", () =>
    withApp(
      `${DEFINITIONS}services:
  web:
    type: python:3.12
    secrets: [api_key]
    schedule:
      - name: tick
        every: '0 * * * *'
        run: 'true'
`,
      async ({ plan }) => {
        const planned = await plan({ artifactBuild: true });
        const others = Object.values(planned.services).filter(({ name }) => name !== "web");
        expect(others).toHaveLength(2);
        expect(others.map(({ secretFiles }) => secretFiles)).toEqual(
          others.map(() => filesOf(planned, "web")),
        );
        expect(filesOf(planned, "web")).toHaveLength(1);
      },
    ));
});

describe("services that share one dependency install", () => {
  const pair = (webSecrets: string, workerSecrets: string) =>
    emitYamlDocument(
      Bun.YAML.parse(`${DEFINITIONS}services:
  web:
    type: python:3.12
    secrets: ${webSecrets}
  worker:
    type: python:3.12
    secrets: ${workerSecrets}
`),
    );
  const jobsOf = (plan: AppPlan) =>
    Object.values(plan.services).filter(({ name }) => name.startsWith("python-env"));

  test("give their job every secret either one has", () =>
    withApp(pair("[api_key, token]", "[token, {source: dsn, target: /etc/pip/dsn}]"), async ({ plan }) => {
      const [job, ...others] = jobsOf(await plan({ artifactBuild: true }));
      expect(others).toEqual([]);
      expect(job?.secretFiles?.map(({ name, target }) => [name, target])).toEqual([
        ["dsn", "/etc/pip/dsn"],
        ["api_key", "/run/secrets/api_key"],
        ["token", "/run/secrets/token"],
      ]);
    }));

  test("keep their install when only one gains a secret", () =>
    withApp(pair("[]", "[]"), async ({ plan: before }) => {
      const storesOf = (plan: AppPlan) =>
        jobsOf(plan).flatMap(({ mounts }) =>
          mounts.flatMap((mount) => (mount.type === "volume" ? [mount.store] : [])),
        );
      const stores = storesOf(await before({ artifactBuild: true }));
      expect(stores).not.toEqual([]);
      await withApp(pair("[]", "[api_key]"), async ({ plan }) => {
        expect(storesOf(await plan({ artifactBuild: true }))).toEqual(stores);
      });
    }));

  test("keep the first service's file when both put one secret at one path", () =>
    withApp(
      pair("[{source: api_key, mode: '0400'}]", "[{source: api_key, mode: '0440'}]"),
      async ({ plan }) => {
        const [job] = jobsOf(await plan({ artifactBuild: true }));
        expect(job?.secretFiles).toMatchObject([{ name: "api_key", mode: 0o400 }]);
      },
    ));

  test.each([
    ["different secrets at one path", "{source: dsn, target: api_key}", /same secret/u],
    ["one secret beneath the other", "{source: dsn, target: api_key/dsn}", /overlap/u],
  ])("are refused with %s, and told how to separate", (_label, grant, advice) =>
    withApp(pair("[api_key]", `[token, ${grant}]`), async ({ plan }) => {
      const error: unknown = await plan({ artifactBuild: true }).then(
        () => undefined,
        (failure: unknown) => failure,
      );
      expect(error).toMatchObject({
        _tag: "LandofileValidationError",
        message: expect.stringMatching(/web and worker share one dependency install/u),
        remediation: expect.stringMatching(advice),
        issues: [{ path: ["services", "worker", "secrets", 1] }],
      });
      expect(error).toMatchObject({ remediation: expect.stringContaining("/app/.venv") });
    }),
  );

  test("name the service whose secret the job's cache would hide", () =>
    withApp(
      pair("[api_key]", "[{source: token, target: /var/lib/lando/uv-cache/token}]"),
      async ({ plan }) => {
        await expect(plan({ artifactBuild: true })).rejects.toMatchObject({
          _tag: "LandofileValidationError",
          issues: [{ path: ["services", "worker", "secrets", 0] }],
        });
      },
    ));
});

const refusals: ReadonlyArray<{
  readonly label: string;
  readonly yaml: string;
  readonly path: ReadonlyArray<string | number>;
  readonly advice: RegExp;
}> = [
  {
    label: "an undeclared secret",
    yaml: `${DEFINITIONS}${web("secrets: [api_kye]")}`,
    path: ["services", "web", "secrets", 0],
    advice: /top-level secrets.*'\$\{secret:api_kye\}'/u,
  },
  {
    label: "a store path written as a name",
    yaml: web("secrets: ['op://team/npm/token']"),
    path: ["services", "web", "secrets", 0],
    advice: /source: '\$\{secret:op:\/\/team\/npm\/token\}' and target: npm-token/u,
  },
  {
    label: "a reference inside other text",
    yaml: web("secrets: ['user:${secret:API_KEY}']"),
    path: ["services", "web", "secrets", 0],
    advice: /top-level secret.*content/u,
  },
  {
    label: "a long entry with a reference inside other text",
    yaml: web("secrets: [{source: '${secret:USER}:${secret:API_KEY}', target: login}]"),
    path: ["services", "web", "secrets", 0],
    advice: /top-level secret.*content/u,
  },
  {
    label: "a reference that is no file name, without a target",
    yaml: web("secrets: ['${secret:op://team/npm/token}']"),
    path: ["services", "web", "secrets", 0],
    advice: /source: '\$\{secret:op:\/\/team\/npm\/token\}' and target: npm-token/u,
  },
  {
    label: "an inline and a named secret at one path",
    yaml: `${DEFINITIONS}${web("secrets: [api_key, '${secret:api_key}']")}`,
    path: ["services", "web", "secrets", 1],
    advice: /own target/u,
  },
  {
    label: "a secret and a config's text at one path",
    yaml: `configs: {app: {content: hello}}\n${DEFINITIONS}${web("configs: [{source: app, target: /etc/app}]\nsecrets: [{source: api_key, target: /etc/app}]")}`,
    path: ["services", "web", "secrets", 0],
    advice: /\/run\/secrets\/api_key/u,
  },
  {
    label: "two sources",
    yaml: `secrets: {a: {file: ./a, environment: A}}\n${web("secrets: [a]")}`,
    path: ["secrets", "a"],
    advice: /exactly one/u,
  },
  {
    label: "no source, even when no service uses it",
    yaml: `secrets: {a: {}}\n${web("")}`,
    path: ["secrets", "a"],
    advice: /exactly one/u,
  },
  {
    label: "an external secret",
    yaml: `secrets: {a: {external: true}}\n${web("secrets: [a]")}`,
    path: ["secrets", "a", "external"],
    advice: /\$\{secret:NAME\}/u,
  },
  {
    label: "literal content",
    yaml: `secrets: {a: {content: hunter2}}\n${web("secrets: [a]")}`,
    path: ["secrets", "a", "content"],
    advice: /\$\{secret:NAME\}/u,
  },
  {
    label: "a name a build option cannot hold",
    yaml: `secrets: {"a,b": {environment: A}}\n${web("secrets: ['a,b']")}`,
    path: ["secrets", "a,b"],
    advice: /letters, digits/u,
  },
  {
    label: "two secrets at one path",
    yaml: `${DEFINITIONS}${web("secrets: [api_key, {source: dsn, target: api_key}]")}`,
    path: ["services", "web", "secrets", 1],
    advice: /own target/u,
  },
  {
    label: "a path Lando reserves",
    yaml: `${DEFINITIONS}${web("secrets: [{source: api_key, target: /run/lando/key}]")}`,
    path: ["services", "web", "secrets", 0, "target"],
    advice: /\/run\/secrets\/api_key/u,
  },
  {
    label: "the same reserved path through /var/run",
    yaml: `${DEFINITIONS}${web("secrets: [{source: api_key, target: /var/run/lando/key}]")}`,
    path: ["services", "web", "secrets", 0, "target"],
    advice: /\/run\/secrets\/api_key/u,
  },
  ...["/proc/key", "/sys", "/dev/shm/key"].map((target) => ({
    label: `the kernel path ${target}`,
    yaml: `${DEFINITIONS}${web(`secrets: [{source: api_key, target: ${target}}]`)}`,
    path: ["services", "web", "secrets", 0, "target"],
    advice: /\/run\/secrets\/api_key/u,
  })),
  {
    label: "a file in a tmpfs that starts empty",
    yaml: `${DEFINITIONS}${web("tmpfs: ['/etc/app:size=1m,notmpcopyup']\nsecrets: [{source: api_key, target: /etc/app/key}]")}`,
    path: ["services", "web", "secrets", 0],
    advice: /notmpcopyup/u,
  },
  {
    label: "a path that climbs out",
    yaml: `${DEFINITIONS}${web("secrets: [{source: api_key, target: ../key}]")}`,
    path: ["services", "web", "secrets", 0, "target"],
    advice: /absolute path/u,
  },
  {
    label: "an owner id no file can have",
    yaml: `${DEFINITIONS}${web("secrets: [{source: api_key, uid: 4294967295}]")}`,
    path: ["services", "web", "secrets", 0, "uid"],
    advice: /number/u,
  },
  {
    label: "a user name as owner",
    yaml: `${DEFINITIONS}${web("secrets: [{source: api_key, uid: www-data}]")}`,
    path: ["services", "web", "secrets", 0, "uid"],
    advice: /number/u,
  },
  {
    label: "a mode outside permission bits",
    yaml: `${DEFINITIONS}${web("secrets: [{source: api_key, mode: '4755'}]")}`,
    path: ["services", "web", "secrets", 0, "mode"],
    advice: /0400/u,
  },
  {
    label: "a file beneath the app mount",
    yaml: `${DEFINITIONS}services: {web: {type: lando, image: "alpine:3.22", secrets: [{source: api_key, target: /app/.npmrc}]}}\n`,
    path: ["services", "web", "secrets", 0],
    advice: /\/run\/secrets\/api_key/u,
  },
  {
    label: "a file beneath a volume",
    yaml: `${DEFINITIONS}${web("storage: [/data]\nsecrets: [{source: api_key, target: /data/key}]")}`,
    path: ["services", "web", "secrets", 0],
    advice: /\/run\/secrets\/api_key/u,
  },
  {
    label: "a file at a mount",
    yaml: `${DEFINITIONS}${web("tmpfs: [/scratch]\nsecrets: [{source: api_key, target: /scratch}]")}`,
    path: ["services", "web", "secrets", 0],
    advice: /\/run\/secrets\/api_key/u,
  },
  {
    label: "a password file on a database Lando gives a password",
    yaml: `${DEFINITIONS}services: {db: {type: "postgres:16", secrets: [api_key], environment: {POSTGRES_PASSWORD_FILE: /run/secrets/api_key}}}\n`,
    path: ["services", "db", "environment", "POSTGRES_PASSWORD_FILE"],
    advice: /services\.db\.creds\.password/u,
  },
];

test.each(refusals)("lint and planning refuse $label", ({ yaml, path, advice }) =>
  expectRefusal(yaml, path, advice),
);

describe("a provider's secret file support", () => {
  const plain = web("secrets: [api_key]");
  const readOnly = web("read_only: true\nsecrets: [api_key]");
  const tmpfs = web("tmpfs: [/run]\nsecrets: [api_key]");
  test.each([
    ["none", "a plain root", plain, false],
    ["writable-root", "a plain root", plain, true],
    ["writable-root", "a read-only root", readOnly, false],
    ["writable-root", "a tmpfs above the file", tmpfs, false],
    ["any-root", "a read-only root", readOnly, true],
    ["any-root", "a tmpfs above the file", tmpfs, true],
  ] as const)("%s with %s", (secretFiles, _label, service, supported) =>
    withApp(`${DEFINITIONS}${service}`, async ({ plan, lint }) => {
      const composeKnobs = { supported: ["read_only" as const] };
      const linted = await lint({ secretFiles, composeKnobs });
      const planned = await plan({ secretFiles, composeKnobs }).then(
        () => undefined,
        (error: unknown) => error,
      );
      if (supported) {
        expect(linted.violations).toEqual([]);
        expect(planned).toBeUndefined();
        return;
      }
      expect(linted.violations).toMatchObject([
        { rule: "landofile.capability", path: ["services", "web", "secrets"] },
      ]);
      expect(planned).toMatchObject({ _tag: "CapabilityError", capability: "secretFiles", service: "web" });
    }),
  );
});
