import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AppPlan, type ProviderCapabilities, type SecretFilePlan, ServiceName } from "@lando/sdk/schema";
import { PluginRegistry } from "@lando/sdk/services";
import { TestRuntimeProvider, planWithCapabilities } from "@lando/sdk/test";
import { emitYamlDocument } from "@lando/sdk/yaml";
import { Effect, Layer } from "effect";
import { appConfigLint } from "../../src/operations/app-config-lint.ts";
import * as Plugins from "../../src/plugins/registry.ts";
import * as BunFileSystem from "../../src/services/file-system.ts";
import { loadLandofileLayers } from "../../src/services/landofile-live.ts";
import * as Planner from "../../src/services/planner.ts";
import { makeTestStateStore } from "../../src/testing/state-store.ts";
import { pathsServiceLayer } from "../paths-service.ts";

const DEFINITIONS = `secrets:
  api_key:
    content: '\${secret:API_KEY}'
  dsn:
    content: 'postgres://app:\${secret:DB_PASSWORD}@db/app'
  cert:
    file: ./missing/cert.pem
  token:
    environment: LANDO_TEST_UNSET_TOKEN
`;

interface App {
  readonly root: string;
  readonly plan: (capabilities?: Partial<ProviderCapabilities>) => Promise<AppPlan>;
  readonly lint: (
    capabilities?: Partial<ProviderCapabilities>,
  ) => Promise<Effect.Success<ReturnType<typeof appConfigLint>>>;
}

const withApp = async (yaml: string, run: (app: App) => Promise<void>) => {
  const root = await mkdtemp(join(tmpdir(), "lando-secret-files-"));
  const file = join(root, ".lando.yml");
  const services = Layer.mergeAll(
    Plugins.layer,
    BunFileSystem.layer,
    pathsServiceLayer(),
    makeTestStateStore().layer,
  );
  try {
    await writeFile(file, `name: secretfiles\nruntime: 4\n${yaml}`);
    await run({
      root,
      plan: (capabilities = {}) =>
        Effect.runPromise(
          loadLandofileLayers(root, file).pipe(
            Effect.flatMap((landofile) =>
              planWithCapabilities(landofile, { ...TestRuntimeProvider.capabilities, ...capabilities }),
            ),
            Effect.provide(Planner.layer.pipe(Layer.provideMerge(services))),
          ),
        ),
      lint: (capabilities = {}) =>
        Effect.runPromise(
          Effect.flatMap(PluginRegistry, (registry) =>
            appConfigLint({ cwd: root }).pipe(
              Effect.provideService(PluginRegistry, {
                ...registry,
                declaredProviderCapabilities: () => ({
                  ...TestRuntimeProvider.capabilities,
                  ...capabilities,
                }),
              }),
            ),
          ).pipe(Effect.provide(services)),
        ),
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
};

/** A service of the image-based type with nothing mounted, so only `extra` decides the outcome. */
const web = (extra: string) => `services:
  web:
    type: lando
    image: alpine:3.22
    appMount: false
    home: false
${extra.replace(/^(?=.)/gmu, "    ")}
`;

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
    ['uid: "33"', { uid: 33 }],
    ['gid: "1000"', { gid: 1000 }],
    ["mode: 0400", { mode: 0o400 }],
    ['mode: "0400"', { mode: 0o400 }],
  ])("grant `%s` is planned", (option, expected) =>
    withApp(`${DEFINITIONS}${web(`secrets:\n  - source: api_key\n    ${option}`)}`, async ({ plan }) => {
      expect(filesOf(await plan(), "web")).toMatchObject([expected]);
    }),
  );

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
    secrets: [api_key]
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
    advice: /top-level secrets/u,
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
  {
    label: "a path that climbs out",
    yaml: `${DEFINITIONS}${web("secrets: [{source: api_key, target: ../key}]")}`,
    path: ["services", "web", "secrets", 0, "target"],
    advice: /absolute path/u,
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
  withApp(emitYamlDocument(Bun.YAML.parse(yaml)), async ({ plan, lint }) => {
    const linted = await lint();
    const finding = linted.violations.find((issue) => Bun.deepEquals([...issue.path], [...path]));
    expect(linted.valid).toBe(false);
    expect(finding?.suggestion).toMatch(advice);
    const failure: unknown = await plan().then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(failure).toMatchObject({
      _tag: "LandofileValidationError",
      issues: expect.arrayContaining([expect.objectContaining({ path })]),
    });
  }),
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
