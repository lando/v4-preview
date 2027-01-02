import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  SchemaDeclarationInputAnnotationId,
  redactValueWithPolicy,
  structuralRedaction,
} from "@lando/sdk/command-result";
import { override, withValueOrigins } from "@lando/sdk/landofile";
import { AbsolutePath, LandofileShape } from "@lando/sdk/schema";
import { SchemaAST as AST, Effect, type Schema } from "effect";
import {
  authoredLiteralAt,
  authoredSourceDocument,
  committedSensitiveLiterals,
  sensitiveLandofileOccurrences,
} from "../src/authored-literal.ts";
import { DEFAULT_LANDOFILE_LOAD_POLICY } from "../src/load-expression-file.ts";
import { type AuthoredDocument, authoredDocumentFrom, emptyProvenance } from "../src/provenance.ts";
import { loadLandofileFile } from "../src/service.ts";
import { landofileSourceDigest } from "../src/source-file.ts";
import { provenanceIn } from "./provenance-support.ts";

test.each(["base", "dist", "upstream", "canonical", "local", "user"] as const)(
  "proves occurrences only from eligible YAML layers: %s",
  async (layer) => {
    const root = await mkdtemp(join(tmpdir(), "lando-literal-proof-"));
    try {
      const file = join(root, ".lando.yml");
      await writeFile(
        file,
        "name: proof\nservices:\n  db:\n    environment:\n      DB_PASSWORD: wordpress\n      NUM_TOKEN: 12345\n",
      );
      const loaded = await Effect.runPromise(
        loadLandofileFile(file, {
          appRoot: root,
          layer,
          policy: DEFAULT_LANDOFILE_LOAD_POLICY,
          pendingSites: [],
          compilationContext: { appRoot: AbsolutePath.make(root), env: {} },
        }),
      );
      expect(
        authoredLiteralAt(loaded.document, provenanceIn(loaded), [
          "services",
          "db",
          "environment",
          "DB_PASSWORD",
        ]),
      ).toBe(layer === "local" || layer === "user" ? undefined : "wordpress");
      expect(
        authoredLiteralAt(loaded.document, provenanceIn(loaded), [
          "services",
          "db",
          "environment",
          "NUM_TOKEN",
        ]),
      ).toBe(layer === "local" || layer === "user" ? undefined : "12345");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

test("proves normalized env-list leaves using their own raw value part", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-list-proof-"));
  try {
    const file = join(root, ".lando.yml");
    await writeFile(file, "services:\n  db:\n    environment:\n      - DB_PASSWORD=wordpress\n");
    const loaded = await Effect.runPromise(loadLandofileFile(file));
    expect(
      authoredLiteralAt(loaded.document, provenanceIn(loaded), [
        "services",
        "db",
        "environment",
        "DB_PASSWORD",
      ]),
    ).toBe("wordpress");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test.each([
  { form: "yaml", content: "template: test\n", raw: "wordpress" },
  { form: "typescript", content: "", raw: "wordpress" },
  { form: "yaml", content: "", raw: "{{ env.PASSWORD }}" },
  { form: "yaml", content: "", raw: "${PASSWORD}" },
  { form: "yaml", content: "", raw: "{{ load('./password') }}" },
  { form: "yaml", content: "", raw: "different" },
] as const)("rejects nonliteral source evidence: %j", ({ form, content, raw }) => {
  const prepared: AuthoredDocument = authoredDocumentFrom(
    { password: "wordpress" },
    { file: "/app/.lando.yml", layer: "canonical", path: [] },
  );
  const document = {
    ...prepared,
    provenance: {
      ...prepared.provenance,
      documents: [
        {
          file: "/app/.lando.yml",
          layer: "canonical" as const,
          form,
          content,
          document: { password: raw },
          digest: landofileSourceDigest(new TextEncoder().encode(content)),
        },
      ],
    },
  };
  expect(authoredLiteralAt(document.value, document.provenance, ["password"])).toBeUndefined();
});

test("does not turn missing or synthesized origins into occurrence evidence", () => {
  const document = { password: "wordpress" };
  expect(authoredLiteralAt(document, undefined, ["password"])).toBeUndefined();
  // An empty origins tree describes no authored path, so it proves nothing.
  const retained = {
    value: document,
    provenance: {
      ...emptyProvenance(
        withValueOrigins({}, () => ({ file: "/app/.lando.yml", layer: "canonical" as const, path: [] }))
          .origins,
      ),
      documents: [
        {
          file: "/app/.lando.yml",
          layer: "canonical" as const,
          form: "yaml" as const,
          content: "",
          document,
          digest: landofileSourceDigest(new Uint8Array()),
        },
      ],
    },
  };
  expect(authoredLiteralAt(retained.value, retained.provenance, ["password"])).toBeUndefined();
});

test("committed proof walks authored directives and list env without proving unrelated leaves", async () => {
  const document = {
    name: "unrelated-name",
    "x-credentials": { password: "extension-only" },
    serviceDefaults: { environment: { DB_PASSWORD: "global-only" } },
    services: {
      db: {
        creds: override({ password: "wordpress" }),
        environment: override(["API_TOKEN=list-private", "PUBLIC=visible"]),
        dotenv: { values: { DB_PASSWORD: "dotenv-private" } },
        labels: { "api.secret": "label-private" },
        extensions: { compose: { labels: { "api.token": "compose-private" } } },
      },
    },
    tooling: {
      run: { env: { DB_PASSWORD: "task-private" }, cmds: [{ env: { API_TOKEN: "step-private" } }] },
    },
    toolingDefaults: { env: { API_TOKEN: "default-private" } },
    events: { "post-start": [{ env: { DB_PASSWORD: "event-private" } }] },
  };
  const prepared = await Effect.runPromise(
    authoredSourceDocument({
      file: "/app/.lando.yml",
      form: "yaml",
      layer: "canonical",
      document,
      content: "",
      digest: landofileSourceDigest(new Uint8Array()),
    }),
  );
  expect(committedSensitiveLiterals(prepared.value, prepared.provenance)).toEqual(
    new Set([
      "wordpress",
      "list-private",
      "dotenv-private",
      "label-private",
      "compose-private",
      "task-private",
      "step-private",
      "default-private",
      "event-private",
    ]),
  );
  expect(
    [...sensitiveLandofileOccurrences(prepared.value)].find(({ value }) => value === "list-private")?.path,
  ).toEqual(["services", "db", "environment", 0]);
  expect(
    [...sensitiveLandofileOccurrences(prepared.value)].find(({ value }) => value === "dotenv-private")?.path,
  ).toEqual(["services", "db", "dotenv", "values", "DB_PASSWORD"]);
});

test.each([
  ["the app tree", "app", ["private"]],
  ["a remote snapshot", "remote", ["private"]],
  ["the user's includes directory", "user", []],
] as const)("classifies a literal included from %s", async (_label, location, committed) => {
  const document = { services: { web: { environment: { API_TOKEN: "private" } } } };
  const prepared = await Effect.runPromise(
    authoredSourceDocument({
      file: "/includes/profile.yml",
      form: "yaml",
      layer: "canonical",
      document,
      content: "",
      digest: landofileSourceDigest(new Uint8Array()),
      include: { kind: "landofile", location },
    }),
  );
  expect([...committedSensitiveLiterals(prepared.value, prepared.provenance)]).toEqual([...committed]);
});

test("a name the author gives a task, page, package, or alias does not make its text a secret", () => {
  const definitions = {
    tooling: {
      "reset-password": "sleep",
      "login-token": override("drush uli"),
      seed: { password: "nested" },
    },
    commandAliases: { custom: { token: "app:info" } },
    pages: { "login-token": "user/login", secret: { service: "web", path: "admin/" } },
    services: {
      web: { globals: { "auth-token": "^4.2.1" }, composer: { packages: { "acme/token": "^2.0" } } },
    },
  };
  const values = (document: unknown) =>
    Array.from(sensitiveLandofileOccurrences(document), ({ value }) => value);
  expect(values(definitions)).toEqual(["nested"]);
  expect(values({ variants: [{ config: definitions }] })).toEqual(["nested"]);
  expect(values({ "x-data": { tooling: { password: "kept" } }, token: "top" })).toEqual(["kept", "top"]);
});

/** Every map in a schema, as a path to one of its entries. */
const mapEntries = (root: Schema.Top): ReadonlySet<string> => {
  const found = new Set<string>();
  const seen = new Set<string>();
  const ids = new Map<AST.AST, number>();
  const members = (ast: AST.AST): readonly AST.AST[] => {
    if (ast.encoding !== undefined) return members(AST.toEncoded(ast));
    if (AST.isSuspend(ast)) return members(ast.thunk());
    if (AST.isUnion(ast)) return ast.types.flatMap(members);
    const input = ast.annotations?.[SchemaDeclarationInputAnnotationId];
    return AST.isAST(input) ? members(input) : [ast];
  };
  const walk = (ast: AST.AST, path: readonly string[]): void => {
    if (path.length > 6) return;
    for (const member of members(ast)) {
      ids.set(member, ids.get(member) ?? ids.size);
      const visit = `${ids.get(member)} ${path.join(" ")}`;
      if (seen.has(visit)) continue;
      seen.add(visit);
      if (AST.isArrays(member))
        for (const item of [...member.elements, ...member.rest]) walk(item, [...path, "0"]);
      if (!AST.isObjects(member)) continue;
      for (const { name, type } of member.propertySignatures) walk(type, [...path, String(name)]);
      for (const { parameter, type } of member.indexSignatures) {
        const entry = [...path, AST.isTemplateLiteral(parameter) ? "x-auth-token" : "auth-token"];
        found.add(JSON.stringify(entry));
        walk(type, entry);
      }
    }
  };
  walk(root.ast, []);
  return found;
};

test("text under a secret-looking key is collected exactly where the schema masks it", () => {
  const maps = mapEntries(LandofileShape);
  const policy = structuralRedaction(LandofileShape);
  const readable: string[] = [];
  const disagreeing = [...maps].filter((entry) => {
    const path: readonly string[] = JSON.parse(entry);
    const document = path.reduceRight<unknown>(
      (value, key) => (key === "0" ? [value] : { [key]: value }),
      "planted",
    );
    const shown = JSON.stringify(redactValueWithPolicy({ redactString: (text) => text }, policy, document));
    if (shown.includes("planted")) readable.push(path.join("."));
    return shown.includes("planted") === Array.from(sensitiveLandofileOccurrences(document)).length > 0;
  });
  expect(disagreeing).toEqual([]);
  expect(readable.sort()).toEqual([
    "commandAliases.custom.auth-token",
    "pages.auth-token",
    "recipe.services.auth-token",
    "services.auth-token.composer.packages.auth-token",
    "services.auth-token.extra_hosts.auth-token",
    "services.auth-token.globals.auth-token",
    "tooling.auth-token",
  ]);
  expect(maps.size).toBeGreaterThan(readable.length + 10);
});

test("build arguments are collected in both forms, and never as committed literals", async () => {
  const build = (args: unknown) => ({ services: { web: { build: { context: ".", args } } } });
  const args = { NPM_TOKEN: "a b private", MYSQL_PASS: "private-pass", TEAM: "ops" };
  for (const document of [build(args), build(Object.entries(args).map((entry) => entry.join("=")))]) {
    const values = Array.from(sensitiveLandofileOccurrences(document), ({ value }) => value);
    expect(values).toEqual(["a b private", "private-pass"]);
    const prepared = await Effect.runPromise(
      authoredSourceDocument({
        file: "/app/.lando.yml",
        form: "yaml",
        layer: "canonical",
        document,
        content: "",
        digest: landofileSourceDigest(new Uint8Array()),
      }),
    );
    expect([...committedSensitiveLiterals(prepared.value, prepared.provenance)]).toEqual([]);
  }
});

test("a count of tokens is no sensitive occurrence, as a map or as a list", () => {
  const document = {
    services: {
      web: { environment: { MAX_TOKENS: 128000, ACCESS_TOKEN: 128001, LANDO_SECRET_TOKENS: 128003 } },
      worker: { environment: ["MAX_TOKENS=128000", "ACCESS_TOKEN=128002", "LANDO_SECRET_TOKENS=128004"] },
    },
  };
  expect(Array.from(sensitiveLandofileOccurrences(document), ({ value }) => value)).toEqual([
    "128001",
    "128003",
    "128002",
    "128004",
  ]);
});
