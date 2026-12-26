import { describe, expect, test } from "bun:test";
import { LandofileAuthoringFragmentNative, LandofileShape } from "@lando/sdk/schema";
import { SchemaAST as AST, Result, Schema } from "effect";
import { executionSiteAt } from "../../src/landofile/execution-site-paths.ts";
import {
  SECRET_BINDING_SITES,
  SECRET_LOWERED_COMMAND_SITES,
  secretCommandBinding,
  secretReferenceSite,
} from "../../src/landofile/secret-binding-sites.ts";
import {
  type SecretReferenceSiteKind,
  getSecretReferenceSite,
} from "../../src/schema/secret-site-annotation.ts";
import { authoringVerdicts, parseOptions, uniformAuthoring } from "./landofile-parity-harness.ts";

const decodeFragment = Schema.decodeUnknownResult(LandofileAuthoringFragmentNative);
const SECRET = "${secret:TOKEN}";

describe("per-site ${secret:...} authoring parity (#3663)", () => {
  const admittedCases: ReadonlyArray<{
    readonly label: string;
    readonly path: readonly (string | number)[];
    readonly input: Record<string, unknown>;
  }> = [
    {
      label: "services.<name>.environment.<KEY> (map)",
      path: ["services", "web", "environment", "API_TOKEN"],
      input: {
        name: "demo",
        services: { web: { type: "lando", image: "alpine", environment: { API_TOKEN: SECRET } } },
      },
    },
    {
      label: "services.<name>.environment[0] (list)",
      path: ["services", "web", "environment", 0],
      input: {
        name: "demo",
        services: { web: { type: "lando", image: "alpine", environment: [`API_TOKEN=${SECRET}`] } },
      },
    },
    {
      label: "services.<name>.creds.password",
      path: ["services", "db", "creds", "password"],
      input: { name: "demo", services: { db: { type: "postgres:16", creds: { password: SECRET } } } },
    },
    {
      label: "services.<name>.creds.rootPassword",
      path: ["services", "db", "creds", "rootPassword"],
      input: { name: "demo", services: { db: { type: "mariadb:11", creds: { rootPassword: SECRET } } } },
    },
    {
      label: "secrets.<name>.content",
      path: ["secrets", "api_key", "content"],
      input: { name: "demo", secrets: { api_key: { content: `token=${SECRET}` } } },
    },
    {
      label: "services.<name>.secrets[0]",
      path: ["services", "web", "secrets", 0],
      input: { name: "demo", services: { web: { type: "node:22", secrets: [SECRET] } } },
    },
    {
      label: "services.<name>.secrets[0].source",
      path: ["services", "web", "secrets", 0, "source"],
      input: {
        name: "demo",
        services: { web: { type: "node:22", secrets: [{ source: SECRET, target: "token" }] } },
      },
    },
    {
      label: "services.<name>.build.secrets[0]",
      path: ["services", "web", "build", "secrets", 0],
      input: {
        name: "demo",
        services: { web: { type: "node:22", build: { artifact: "true", secrets: [SECRET] } } },
      },
    },
    {
      label: "services.<name>.build.secrets[0].source",
      path: ["services", "web", "build", "secrets", 0, "source"],
      input: {
        name: "demo",
        services: {
          web: { type: "node:22", build: { context: ".", secrets: [{ source: SECRET, target: "token" }] } },
        },
      },
    },
    {
      label: "tooling.<task>.env.<KEY>",
      path: ["tooling", "deploy", "env", "API_TOKEN"],
      input: { name: "demo", tooling: { deploy: { cmd: "echo ok", env: { API_TOKEN: SECRET } } } },
    },
    {
      label: "tooling.<task>.cmds[0].env.<KEY>",
      path: ["tooling", "deploy", "cmds", 0, "env", "API_TOKEN"],
      input: {
        name: "demo",
        tooling: { deploy: { cmds: [{ cmd: "echo ok", env: { API_TOKEN: SECRET } }] } },
      },
    },
    {
      label: "toolingDefaults.env.<KEY>",
      path: ["toolingDefaults", "env", "API_TOKEN"],
      input: { name: "demo", toolingDefaults: { env: { API_TOKEN: SECRET } } },
    },
    {
      label: "tooling.<task>.vars.<name>.env.<KEY>",
      path: ["tooling", "deploy", "vars", "token", "env", "API_TOKEN"],
      input: {
        name: "demo",
        tooling: {
          deploy: { cmd: "echo ok", vars: { token: { sh: "echo ok", env: { API_TOKEN: SECRET } } } },
        },
      },
    },
    {
      label: "events.<event>[0].env.<KEY>",
      path: ["events", "post-start", 0, "env", "API_TOKEN"],
      input: { name: "demo", events: { "post-start": [{ cmd: "echo ok", env: { API_TOKEN: SECRET } }] } },
    },
    {
      label: "tooling.<task> (string shorthand)",
      path: ["tooling", "ping"],
      input: { name: "demo", tooling: { ping: `curl -H ${SECRET}` } },
    },
    {
      label: "tooling.<task>.cmd (string)",
      path: ["tooling", "ping", "cmd"],
      input: { name: "demo", tooling: { ping: { cmd: `curl -H ${SECRET}` } } },
    },
    {
      label: "tooling.<task>.cmds[0] (string step)",
      path: ["tooling", "ping", "cmds", 0],
      input: { name: "demo", tooling: { ping: { cmds: [`curl -H ${SECRET}`] } } },
    },
    {
      label: "tooling.<task>.cmds[0].cmd",
      path: ["tooling", "ping", "cmds", 0, "cmd"],
      input: { name: "demo", tooling: { ping: { cmds: [{ cmd: `curl -H ${SECRET}` }] } } },
    },
    {
      label: "tooling.<task>.vars.<name>.sh",
      path: ["tooling", "ping", "vars", "who", "sh"],
      input: {
        name: "demo",
        tooling: { ping: { cmd: "echo ok", vars: { who: { sh: `curl -H ${SECRET}` } } } },
      },
    },
    {
      label: "events.<event>[0] (string step)",
      path: ["events", "post-start", 0],
      input: { name: "demo", events: { "post-start": [`curl -H ${SECRET}`] } },
    },
    {
      label: "events.<event>[0].cmd",
      path: ["events", "post-start", 0, "cmd"],
      input: { name: "demo", events: { "post-start": [{ cmd: `curl -H ${SECRET}` }] } },
    },
    {
      label: "events.<event>[0].defer (string)",
      path: ["events", "post-start", 0, "defer"],
      input: { name: "demo", events: { "post-start": [{ defer: `curl -H ${SECRET}` }] } },
    },
  ];

  test.each(admittedCases)(
    "admits ${secret:...} at $label in editor, standard, and fragment decodes",
    async ({ path, input }) => {
      expect(secretReferenceSite(path)).toBeDefined();
      expect(await authoringVerdicts(input)).toEqual(uniformAuthoring(true));
      expect(Result.isSuccess(decodeFragment(input, parseOptions))).toBe(true);
    },
  );

  const refusedCases: ReadonlyArray<{
    readonly label: string;
    readonly path: readonly (string | number)[];
    readonly input: Record<string, unknown>;
  }> = [
    {
      label: "top-level name",
      path: ["name"],
      input: { name: SECRET },
    },
    {
      label: "services.<name>.command (string)",
      path: ["services", "web", "command"],
      input: { name: "demo", services: { web: { type: "nginx", command: `echo ${SECRET}` } } },
    },
    {
      label: "services.<name>.command[0] (argv)",
      path: ["services", "web", "command", 0],
      input: { name: "demo", services: { web: { type: "nginx", command: ["echo", SECRET] } } },
    },
    {
      label: "services.<name>.entrypoint",
      path: ["services", "web", "entrypoint"],
      input: { name: "demo", services: { web: { type: "nginx", entrypoint: SECRET } } },
    },
    {
      label: "services.<name>.image",
      path: ["services", "web", "image"],
      input: { name: "demo", services: { web: { type: "lando", image: `busybox:${SECRET}` } } },
    },
    {
      label: "services.<name>.build.args.<KEY>",
      path: ["services", "web", "build", "args", "TOKEN"],
      input: {
        name: "demo",
        services: { web: { type: "lando", build: { context: ".", args: { TOKEN: SECRET } } } },
      },
    },
    {
      label: "services.<name>.dotenv.values.<KEY>",
      path: ["services", "web", "dotenv", "values", "API_TOKEN"],
      input: {
        name: "demo",
        services: { web: { type: "php:8.4", dotenv: { values: { API_TOKEN: SECRET } } } },
      },
    },
    {
      label: "services.<name>.creds.user",
      path: ["services", "db", "creds", "user"],
      input: { name: "demo", services: { db: { type: "postgres:16", creds: { user: SECRET } } } },
    },
    {
      label: "services.<name>.healthcheck",
      path: ["services", "web", "healthcheck"],
      input: { name: "demo", services: { web: { type: "nginx", healthcheck: `curl -H ${SECRET}` } } },
    },
    {
      label: "services.<name>.schedule[0].run",
      path: ["services", "web", "schedule", 0, "run"],
      input: {
        name: "demo",
        services: {
          web: { type: "nginx", schedule: [{ name: "job", every: "@hourly", run: `echo ${SECRET}` }] },
        },
      },
    },
    {
      label: "services.<name>.configs[0]",
      path: ["services", "web", "configs", 0],
      input: { name: "demo", services: { web: { type: "nginx", configs: [SECRET] } } },
    },
    {
      label: "services.<name>.secrets[0].target",
      path: ["services", "web", "secrets", 0, "target"],
      input: {
        name: "demo",
        services: { web: { type: "nginx", secrets: [{ source: "a", target: SECRET }] } },
      },
    },
    {
      label: "secrets.<name>.file",
      path: ["secrets", "api_key", "file"],
      input: { name: "demo", secrets: { api_key: { file: SECRET } } },
    },
    {
      label: "tooling.<task>.cmd[0] (argv)",
      path: ["tooling", "ping", "cmd", 0],
      input: { name: "demo", tooling: { ping: { cmd: ["curl", SECRET] } } },
    },
    {
      label: "tooling.<task>.dir",
      path: ["tooling", "ping", "dir"],
      input: { name: "demo", tooling: { ping: { cmd: "echo ok", dir: SECRET } } },
    },
    {
      label: "events.<event>[0].lando",
      path: ["events", "post-start", 0, "lando"],
      input: { name: "demo", events: { "post-start": [{ lando: SECRET }] } },
    },
    {
      label: "top-level x-* extension",
      path: ["x-note"],
      input: { name: "demo", "x-note": SECRET },
    },
    {
      label: "nested x-* extension array item",
      path: ["x-meta", "items", 0],
      input: { name: "demo", "x-meta": { items: [SECRET] } },
    },
    {
      label: "service-level x-* extension",
      path: ["services", "web", "x-note"],
      input: { name: "demo", services: { web: { type: "nginx", "x-note": SECRET } } },
    },
  ];

  test.each(refusedCases)(
    "refuses ${secret:...} at $label in editor, standard, and fragment decodes",
    async ({ path, input }) => {
      expect(secretReferenceSite(path)).toBeUndefined();
      expect(await authoringVerdicts(input)).toEqual(uniformAuthoring(false));
      expect(Result.isFailure(decodeFragment(input, parseOptions))).toBe(true);
      // The secret alone is refused: the same input with plain text decodes.
      const plain: unknown = JSON.parse(JSON.stringify(input).replaceAll(SECRET, "plain"));
      expect(Result.isSuccess(decodeFragment(plain, parseOptions))).toBe(true);
    },
  );

  const grantLists: ReadonlyArray<readonly [string, (grant: unknown) => Record<string, unknown>]> = [
    ["secrets", (grant) => ({ type: "node:22", secrets: [grant] })],
    ["build.secrets", (grant) => ({ type: "node:22", build: { artifact: "true", secrets: [grant] } })],
  ];
  describe.each(grantLists)("a %s entry in an editor", (_list, service) => {
    const verdicts = (grant: unknown) =>
      authoringVerdicts({ name: "demo", services: { web: service(grant) } });

    test.each([
      "api_key",
      SECRET,
      "${secret:op://Dev Vault/npm/token}",
      "{{ secrets.TOKEN }}",
      '{{ secrets["op://team/npm/token"] }}',
      "{{ services.db.creds.password }}",
      "{{ env.STAGE }}_token",
    ])("accepts %s", async (source) => {
      expect(await verdicts(source)).toEqual(uniformAuthoring(true));
      expect(await verdicts({ source, target: "token" })).toEqual(uniformAuthoring(true));
    });

    // Loading still reads these, so lint can say what to write instead.
    test.each([`user:${SECRET}`, `${SECRET}\n`, `${SECRET}${SECRET}`, `{{ env.USER }}:${SECRET}`])(
      "refuses %j",
      async (source) => {
        const refused = { ...uniformAuthoring(false), decode: true, standard: true };
        expect(await verdicts(source)).toEqual(refused);
        expect(await verdicts({ source, target: "token" })).toEqual(refused);
      },
    );
  });

  test("every annotated secret leaf in LandofileShape.ast maps 1-to-1 to documented sites", () => {
    const discovered: Array<{
      readonly path: readonly (string | number)[];
      readonly kind: SecretReferenceSiteKind;
    }> = [];
    const seen = new Set<string>();
    const sampleKey = (path: readonly (string | number)[]): string =>
      path[0] === "events" && path.length === 1 ? "post-start" : "sample";

    const visit = (node: AST.AST, path: readonly (string | number)[], active: ReadonlySet<AST.AST>): void => {
      const ast = AST.toEncoded(node);
      if (active.has(ast)) return;
      const nextActive = new Set(active);
      nextActive.add(ast);
      switch (ast._tag) {
        case "Union":
          for (const member of ast.types) visit(member, path, nextActive);
          return;
        case "Suspend":
          visit(ast.thunk(), path, nextActive);
          return;
        case "Declaration":
          for (const param of ast.typeParameters) visit(param, path, nextActive);
          return;
        case "Arrays":
          for (const [index, elem] of ast.elements.entries()) visit(elem, [...path, index], nextActive);
          for (const rest of ast.rest) visit(rest, [...path, 0], nextActive);
          return;
        case "Objects":
          for (const prop of ast.propertySignatures) {
            if (typeof prop.name === "string") visit(prop.type, [...path, prop.name], nextActive);
          }
          for (const idx of ast.indexSignatures) visit(idx.type, [...path, sampleKey(path)], nextActive);
          return;
        case "String":
        case "TemplateLiteral": {
          const kind = getSecretReferenceSite(ast);
          if (kind === undefined) return;
          const id = `${kind}:${JSON.stringify(path)}`;
          if (seen.has(id)) return;
          seen.add(id);
          discovered.push({ path, kind });
          return;
        }
        default:
          return;
      }
    };

    visit(LandofileShape.ast, [], new Set());
    expect(discovered.length).toBeGreaterThan(0);

    for (const { path, kind } of discovered) {
      expect(secretReferenceSite(path)).toBe(kind);
      if (kind !== "lowered-command") {
        expect(SECRET_BINDING_SITES.some((site) => site.matches(path))).toBe(true);
      } else {
        const match = executionSiteAt(path);
        expect(match).toBeDefined();
        expect(
          SECRET_LOWERED_COMMAND_SITES.some((site) => match !== undefined && site.matches(match, path)),
        ).toBe(true);
        expect(secretCommandBinding(path)).toBeDefined();
      }
    }
  });
});

describe("x-* extension value authoring parity (#3667)", () => {
  test.each([
    ["top-level braced shell parameter", { name: "demo", "x-note": "${HOME}" }],
    ["nested object braced shell parameter", { name: "demo", "x-meta": { nested: "pre-${HOME}-post" } }],
    ["nested array braced shell parameter", { name: "demo", "x-meta": { items: [1, "${HOME}"] } }],
    [
      "service-level braced shell parameter",
      { name: "demo", services: { web: { type: "nginx", "x-note": "${HOME}" } } },
    ],
  ])("rejects %s across editor, standard, and fragment decodes", async (_label, input) => {
    expect(await authoringVerdicts(input)).toEqual(uniformAuthoring(false));
    expect(Result.isFailure(decodeFragment(input, parseOptions))).toBe(true);
  });

  test("accepts valid nested JSON and expressions in x-* extension values", async () => {
    const input = {
      name: "demo",
      "x-meta": {
        flag: true,
        count: 3,
        empty: null,
        items: ["plain", "{{ env.FOO }}", "$${HOME}", "${{ github.sha }}"],
      },
      services: { web: { type: "nginx", "x-tag": "{{ env.TAG }}" } },
    };
    expect(await authoringVerdicts(input)).toEqual(uniformAuthoring(true));
    expect(Result.isSuccess(decodeFragment(input, parseOptions))).toBe(true);
  });
});
