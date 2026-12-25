import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { override, withValueOrigins } from "@lando/sdk/landofile";
import { AbsolutePath } from "@lando/sdk/schema";
import { Effect } from "effect";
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

test("a name the author gives a task, package, or alias does not make its text a secret", () => {
  const definitions = {
    tooling: {
      "reset-password": "sleep",
      "login-token": override("drush uli"),
      seed: { password: "nested" },
    },
    commandAliases: { custom: { token: "app:info" } },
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
