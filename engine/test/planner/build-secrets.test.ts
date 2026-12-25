import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { type AppPlan, ServiceName } from "@lando/sdk/schema";
import { emitYamlDocument } from "@lando/sdk/yaml";
import { DEFINITIONS, expectRefusal, web, withApp } from "./secret-app-fixture.ts";

const SUPPORTED = { buildSecrets: true, artifactBuild: true };
const secretsOf = (plan: AppPlan, service: string) => plan.services[ServiceName.make(service)]?.buildSecrets;
const built = (secrets: string, build = "artifact: ['true']") => {
  const service = web(`build:\n  secrets: ${secrets}\n  ${build}`);
  return build.includes("context") ? service.replace(/^.*image:.*\n/mu, "") : service;
};

const withBuildSecrets = (service: { readonly build?: object }) => ({
  type: "python:3.12",
  ...service,
  build: { secrets: ["api_key"], artifact: ["true"], ...service.build },
});

describe("build secrets in a plan", () => {
  test.each([
    ["a build.artifact step", "artifact: ['true']"],
    ["a Dockerfile", "context: ."],
    ["both", "context: .\n  artifact: ['true']"],
  ])("name each source without reading it, beside %s", (_label, build) =>
    withApp(`${DEFINITIONS}${built("[token, api_key, cert]", build)}`, async ({ root, plan, lint }) => {
      const defaults = { uid: 0, gid: 0, mode: 0o444 };
      const planned = await plan(SUPPORTED);
      expect<unknown>(secretsOf(planned, "web")).toEqual([
        {
          ...defaults,
          name: "api_key",
          id: "api_key",
          source: { kind: "value", value: { _tag: "SecretRef", reference: "API_KEY" } },
        },
        {
          ...defaults,
          name: "cert",
          id: "cert",
          source: { kind: "file", path: join(root, "missing/cert.pem"), relativeTo: "app" },
        },
        {
          ...defaults,
          name: "token",
          id: "token",
          source: { kind: "environment", variable: "LANDO_TEST_UNSET_TOKEN" },
        },
      ]);
      expect(planned.services[ServiceName.make("web")]?.secretFiles).toBeUndefined();
      expect((await lint(SUPPORTED)).violations).toEqual([]);
    }),
  );

  test("take a reference where the build uses it", () =>
    withApp(
      built(`
    - '\${secret:NPM_TOKEN}'
    - source: '\${secret:op://team/npm/token}'
      target: other-token`),
      async ({ plan, lint }) => {
        const defaults = { uid: 0, gid: 0, mode: 0o444 };
        const from = (reference: string) => ({
          kind: "value",
          value: { _tag: "SecretRef", reference },
        });
        expect<unknown>(secretsOf(await plan(SUPPORTED), "web")).toEqual([
          { ...defaults, name: "NPM_TOKEN", id: "NPM_TOKEN", source: from("NPM_TOKEN") },
          { ...defaults, name: "other-token", id: "other-token", source: from("op://team/npm/token") },
        ]);
        expect((await lint(SUPPORTED)).violations).toEqual([]);
      },
    ));

  test.each([
    ["target: npm", { id: "npm" }],
    ["uid: 33", { uid: 33 }],
    ['gid: "1000"', { gid: 1000 }],
    ["mode: 0400", { mode: 0o400 }],
    ['mode: "0400"', { mode: 0o400 }],
  ])("grant `%s` is planned", (option, expected) =>
    withApp(`${DEFINITIONS}${built(`\n    - source: api_key\n      ${option}`)}`, async ({ plan }) => {
      expect(secretsOf(await plan(SUPPORTED), "web")).toMatchObject([expected]);
    }),
  );

  test.each([
    [
      "a worker, a sidecar, and a dependency job",
      "schedule:\n  - name: tick\n    every: '0 * * * *'\n    run: 'true'",
      "worker:\n  from: web\n  command: sleep 1000",
      3,
    ],
    ["a prepare job and a dependency job", "build:\n  prepare: ['true']", "", 2],
  ])("reach %s, which use the same image steps", (_label, web, sibling, count) =>
    withApp(
      emitYamlDocument({
        ...Object(Bun.YAML.parse(DEFINITIONS)),
        services: {
          web: withBuildSecrets(Object(Bun.YAML.parse(web))),
          other: { type: "lando", image: "alpine:3.22" },
          ...Object(Bun.YAML.parse(sibling)),
        },
      }),
      async ({ plan }) => {
        const planned = await plan(SUPPORTED);
        const derived = Object.values(planned.services).filter(
          ({ name }) => name !== "web" && name !== "other",
        );
        expect(derived.map(({ buildSecrets }) => buildSecrets)).toEqual(
          Array.from({ length: count }, () => secretsOf(planned, "web")),
        );
        expect(secretsOf(planned, "web")).toHaveLength(1);
        expect(secretsOf(planned, "other")).toBeUndefined();
      },
    ),
  );
});

test.each([
  {
    label: "an undeclared secret",
    grants: "[api_kye]",
    path: [0],
    advice: /top-level secrets.*'\$\{secret:api_kye\}'/u,
  },
  {
    label: "a reference inside other text",
    grants: "['user:${secret:API_KEY}']",
    path: [0],
    advice: /top-level secret.*content/u,
  },
  {
    label: "a reference that is no id, without a target",
    grants: "['${secret:op://team/npm/token}']",
    path: [0],
    advice: /target: npm-token/u,
  },
  {
    label: "a store path in an entry that has its id",
    grants: "[{source: 'op://vault/item/field', target: npm}]",
    path: [0],
    advice: /^Set source to '\$\{secret:op:\/\/vault\/item\/field\}' to read it from a secret store\.$/u,
  },
  {
    label: "an inline and a named secret with one id",
    grants: "[{source: dsn, target: API_KEY}, '${secret:API_KEY}']",
    path: [1],
    advice: /own target/u,
  },
  {
    label: "two secrets with one id",
    grants: "[api_key, {source: dsn, target: api_key}]",
    path: [1],
    advice: /own target/u,
  },
  {
    label: "an id that is a path",
    grants: "[{source: api_key, target: /root/.npmrc}]",
    path: [0, "target"],
    advice: /\/run\/secrets\/<id>/u,
  },
  {
    label: "an id that would add a mount option",
    grants: "['{source: api_key}', {source: api_key, target: 'a,uid=0'}]",
    path: [1, "target"],
    advice: /letters, digits/u,
  },
  {
    label: "a mode outside permission bits",
    grants: "[{source: api_key, mode: '4755'}]",
    path: [0, "mode"],
    advice: /0400/u,
  },
  {
    label: "a user name as owner",
    grants: "[{source: api_key, uid: node}]",
    path: [0, "uid"],
    advice: /number/u,
  },
  {
    label: "secrets with only a build.app step",
    grants: "[api_key]",
    build: "app: ['true']",
    path: [],
    advice: /services\.web\.build\.artifact.*services\.web\.secrets/u,
  },
])("lint and planning refuse $label", ({ grants, build, path, advice }) =>
  expectRefusal(
    `${DEFINITIONS}${built(grants, build)}`,
    ["services", "web", "build", "secrets", ...path],
    advice,
  ),
);

test("lint and planning refuse a provider that cannot give secrets to a build", () =>
  withApp(`${DEFINITIONS}${built("[api_key]")}`, async ({ plan, lint }) => {
    const unsupported = { ...SUPPORTED, buildSecrets: false };
    expect((await lint(unsupported)).violations).toMatchObject([
      {
        rule: "landofile.capability",
        path: ["services", "web", "build", "secrets"],
        suggestion: expect.stringMatching(/services\.web\.build\.app.*services\.web\.secrets/u),
      },
    ]);
    await expect(plan(unsupported)).rejects.toMatchObject({
      _tag: "CapabilityError",
      capability: "buildSecrets",
      service: "web",
    });
  }));
