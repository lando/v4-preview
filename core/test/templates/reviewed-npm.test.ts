import { expect, test } from "bun:test";
import { readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { templateRunnableDigest } from "@lando/engine/templates/consent-policy";
import { compileTemplateDeclarations, parseTemplateSource } from "@lando/scaffold/template";
import { sha256Hex } from "@lando/sdk/digest";
import { withTestSources } from "@lando/source-acquisition/testing";
import { Effect, Result } from "effect";
import { makeProcessTestDir } from "../../../scripts/test-preload-teardown.ts";
import { acquireReviewedNpm, inspectReviewedNpm } from "../../src/cli/templates/reviewed-npm.ts";
import { defaultNpmRegistryClient } from "../../src/recipes/npm-registry-client.ts";
import { parseNpmRegistryConfig } from "../../src/recipes/npm-registry-config.ts";

const name = "@fixture/reviewed";
const version = "1.2.3";
const id = "starter";
const ref = "index:fixture";
const title = "Fixture starter";
const description = "Synthetic files-only template";
const manifest = `id: ${id}\ntitle: ${title}\ndescription: ${description}\nversion: "${version}"\nsteps:\n  - files: {}\n`;

const parsed = Result.getOrThrow(parseTemplateSource(manifest));
const compiled = Result.getOrThrow(compileTemplateDeclarations(parsed, true));
const runnableDigest = templateRunnableDigest({
  id,
  title,
  description,
  version,
  questions: [],
  steps: compiled.steps,
});

const fixture = async (overrides: Record<string, string | Uint8Array> = {}) => {
  const bytes = new Uint8Array(
    await (
      await new Bun.Archive(
        {
          "package/package.json": JSON.stringify({ name, version }),
          "package/template.yml": manifest,
          "package/files/z.txt": "z\n",
          "package/files/a.txt": "a\n",
          ...overrides,
        },
        { compress: "gzip" },
      ).blob()
    ).arrayBuffer(),
  );
  const entry = {
    name: "fixture",
    kind: "template",
    summary: description,
    locator: {
      kind: "npm" as const,
      name,
      version,
      integrity: {
        algorithm: "sha512" as const,
        hex: new Bun.CryptoHasher("sha512").update(bytes).digest("hex"),
      },
    },
    runnableDigest,
  };
  return { bytes, entry };
};

const indexDocument = (entry: unknown) => JSON.stringify({ schemaVersion: 1, entries: [entry] });
const expected = (locator: Awaited<ReturnType<typeof fixture>>["entry"]["locator"]) => ({
  ref,
  locator,
  id,
  files: ["a", "z"].map((letter) => ({
    path: `${letter}.txt`,
    action: "copy" as const,
    digest: sha256Hex(`${letter}\n`),
  })),
  runnableDigest,
});

test("inspects a reviewed exact npm package entirely from local bytes", async () => {
  const { bytes, entry } = await fixture();
  expect(await Effect.runPromise(inspectReviewedNpm(indexDocument(entry), ref, bytes))).toEqual(
    expected(entry.locator),
  );
});

const review = async (
  document: string,
  bytes: Uint8Array<ArrayBuffer>,
  evidence?: {
    packument: Uint8Array<ArrayBuffer>;
    routes: readonly string[];
  },
) => {
  const cwd = makeProcessTestDir("reviewed-npm-");
  // Bun maintains its own cache under HOME, independently of Lando's configured roots.
  const home = makeProcessTestDir("reviewed-npm-home-");
  const indexPath = join(cwd, "index.json");
  const archivePath = join(cwd, "package.tgz");
  await Promise.all([Bun.write(indexPath, document), Bun.write(archivePath, bytes)]);
  const metadataPath = join(cwd, "metadata.json");
  if (evidence) await Bun.write(metadataPath, evidence.packument);
  const args = evidence ? ["--packument", metadataPath, ...evidence.routes] : [];
  const script = resolve(import.meta.dir, "../../../scripts/check-reviewed-npm.ts");
  const child = Bun.spawn([process.execPath, "run", script, indexPath, ref, archivePath, ...args], {
    cwd,
    env: {
      HOME: home,
      USERPROFILE: home,
      LANDO_USER_CONF_ROOT: join(cwd, "conf"),
      LANDO_USER_CACHE_ROOT: join(cwd, "cache"),
      LANDO_USER_DATA_ROOT: join(cwd, "data"),
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  expect((await readdir(cwd)).sort()).toEqual([
    "index.json",
    ...(evidence ? ["metadata.json"] : []),
    "package.tgz",
  ]);
  if (evidence) expect(await Bun.file(metadataPath).bytes()).toEqual(evidence.packument);
  expect(await Bun.file(indexPath).bytes()).toEqual(new TextEncoder().encode(document));
  expect(await Bun.file(archivePath).bytes()).toEqual(bytes);
  return { exitCode, stdout, stderr };
};

test("reviews an index entry with the offline npm review script", async () => {
  const { bytes, entry } = await fixture();
  const { exitCode, stdout, stderr } = await review(indexDocument(entry), bytes);
  expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" });
  expect(JSON.parse(stdout)).toEqual(expected(entry.locator));
});

test("checks an exact scoped registry response and independently expected transfer against local bytes", async () => {
  const { bytes, entry } = await fixture();
  const registry = "https://registry.example.test:8443/team/";
  const tarball = "https://archives.example.test/releases/starter.tgz";
  const integrity = `sha384-${new Bun.CryptoHasher("sha384").update(bytes).digest("base64")}`;
  const row = { name, version, dist: { tarball, integrity } };
  const packument = new TextEncoder().encode(JSON.stringify({ name, versions: { [version]: row } }));
  const metadataUrl = `${registry}@fixture%2freviewed`;
  const responses: { url: string; bytes: Uint8Array<ArrayBuffer> }[] = [];
  const client = defaultNpmRegistryClient({
    snapshot: async () => parseNpmRegistryConfig(`@fixture:registry=${registry}`, {}, "/synthetic/npmrc"),
    fetchJson: async (url, options) => {
      expect(url).toBe(metadataUrl);
      expect(options?.headers).toEqual([{ name: "accept", value: "application/json" }]);
      responses.push({ url, bytes: packument.slice() });
      return { status: 200, bytes: packument };
    },
    archive: {
      fetch: async (url, options) => {
        expect(url).toBe(tarball);
        expect(options?.authorization).toBeUndefined();
        responses.push({ url, bytes: bytes.slice() });
        return bytes;
      },
    },
  });
  await withTestSources({ npmRegistry: client }, ({ session }) =>
    Effect.gen(function* () {
      const pin = yield* session.resolveNpm({ name, selector: version });
      expect(pin.registry).toBe(registry);
      yield* session.materializeNpm(pin);
    }),
  );
  expect(responses.map(({ url }) => url)).toEqual([metadataUrl, tarball]);
  const [metadata, archive] = responses;
  if (!metadata || !archive) throw new Error("Incomplete synthetic registry capture");
  const routes = [registry, metadata.url, tarball];
  const document = indexDocument(entry);
  const result = await review(document, archive.bytes, { packument: metadata.bytes, routes });
  expect(result.exitCode, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual({ ...expected(entry.locator), checkedPackument: true });
  const wrong = await review(document, archive.bytes, {
    packument: new TextEncoder().encode(
      JSON.stringify({ name, versions: { [version]: { ...row, name: "private-marker" } } }),
    ),
    routes,
  });
  expect(wrong.exitCode).toBe(1);
  expect(wrong.stdout).toBe("");
  expect(wrong.stderr).toContain("index-mismatch");
  expect(wrong.stderr).not.toContain("private-marker");
  const partial = await review(document, bytes, { packument, routes: [registry] });
  expect(partial.exitCode).toBe(2);
}, 30000);

test("preserves an invalid leading BOM and reports failure without echoing input", async () => {
  const { bytes, entry } = await fixture();
  const result = await review(
    `\uFEFF${indexDocument({ ...entry, summary: "private fixture marker" })}`,
    bytes,
  );
  expect(result.exitCode).toBe(1);
  expect(result.stdout).toBe("");
  expect(result.stderr).toContain("SourceIndexDecodeError");
  expect(result.stderr).not.toContain("private fixture marker");
});

test("rejects a package whose bytes, identity, version or runnable digest differ from the review", async () => {
  const { bytes, entry } = await fixture();
  for (const changed of [
    { ...entry, locator: { ...entry.locator, name: "@fixture/other" } },
    { ...entry, locator: { ...entry.locator, version: "1.2.4" } },
    {
      ...entry,
      locator: { ...entry.locator, integrity: { ...entry.locator.integrity, hex: "0".repeat(128) } },
    },
    { ...entry, runnableDigest: "0".repeat(64) },
  ]) {
    const error = await Effect.runPromise(
      Effect.flip(inspectReviewedNpm(indexDocument(changed), ref, bytes)),
    );
    expect(error).toMatchObject({ _tag: "TemplateSourceError", kind: "index-mismatch" });
  }
});

test("rejects malformed index data, the wrong entry kind, and an absent subdirectory", async () => {
  const { bytes, entry } = await fixture();
  const refuse = (document: string) =>
    Effect.runPromise(Effect.flip(acquireReviewedNpm(document, ref, bytes)));
  expect(await refuse("{")).toMatchObject({ _tag: "SourceIndexDecodeError" });
  expect(await refuse(indexDocument({ ...entry, kind: "recipe" }))).toMatchObject({ kind: "index-missing" });
  expect(
    await refuse(indexDocument({ ...entry, locator: { ...entry.locator, subdir: "missing" } })),
  ).toMatchObject({ kind: "index-mismatch" });
});

test.each([
  [
    "unsupported steps",
    { "package/template.yml": manifest.replace("files: {}", "message: synthetic") },
    "TemplateManifestError",
  ],
  ["oversized manifest", { "package/template.yml": "x".repeat(1024 * 1024 + 1) }, "TemplateManifestError"],
  ["case aliases", { "package/files/A.txt": "different case\n" }, "TemplateSourceError"],
  ["colliding rendered output", { "package/files/a.txt.tmpl": "duplicate" }, "TemplateConflictError"],
] as const)("rejects %s even when the tarball integrity matches", async (_label, overrides, tag) => {
  const { bytes, entry } = await fixture(overrides);
  const failure = await Effect.runPromise(Effect.flip(acquireReviewedNpm(indexDocument(entry), ref, bytes)));
  expect(failure._tag).toBe(tag);
});

test("captures only the exact reviewed subdirectory and binds file changes to the tarball pin", async () => {
  const literal = "{{ values.example }}";
  const binary = Uint8Array.of(0, 255, 17);
  const nested = (content: string) =>
    fixture({
      "package/examples/site/template.yml": manifest,
      "package/examples/site/files/deep/page.tmpl": content,
      "package/examples/site/files/raw.bin": binary,
      "package/examples/site-extra/files/ignored": "sibling",
    });
  const original = await nested(literal);
  const changed = await nested("two");
  const document = (entry: typeof original.entry) =>
    indexDocument({ ...entry, locator: { ...entry.locator, subdir: "examples/site" } });
  const preview = (entry: typeof original.entry, bytes: Uint8Array) =>
    inspectReviewedNpm(document(entry), ref, bytes);
  const first = await Effect.runPromise(preview(original.entry, original.bytes));
  const acquired = await Effect.runPromise(acquireReviewedNpm(document(original.entry), ref, original.bytes));
  const { files, ...identity } = acquired;
  const archiveByte = original.bytes[0] ?? 0;
  original.bytes[0] = archiveByte ^ 0xff;
  const consumed = [];
  for (const file of files) {
    const initial = await Effect.runPromise(file.read);
    const digest = sha256Hex(initial);
    initial.fill(0);
    const repeated = await Effect.runPromise(file.read);
    expect(repeated).toEqual(file.rendered ? new TextEncoder().encode(literal) : binary);
    consumed.push({ path: file.path, action: file.rendered ? "render" : "copy", digest });
  }
  expect({ ...identity, files: consumed }).toEqual(first);
  expect(first.files).toEqual([
    { path: "deep/page", action: "render", digest: sha256Hex(literal) },
    { path: "raw.bin", action: "copy", digest: sha256Hex(binary) },
  ]);
  expect(
    await Effect.runPromise(Effect.flip(acquireReviewedNpm(document(original.entry), ref, original.bytes))),
  ).toMatchObject({
    kind: "index-mismatch",
  });
  expect(first.locator.subdir).toBe("examples/site");
  expect(await Effect.runPromise(Effect.flip(preview(original.entry, changed.bytes)))).toMatchObject({
    kind: "index-mismatch",
  });
  const next = await Effect.runPromise(preview(changed.entry, changed.bytes));
  expect(next.runnableDigest).toBe(first.runnableDigest);
  expect(next.locator.integrity).not.toEqual(first.locator.integrity);
});

test.each([
  ["fixture", "index-invalid-name"],
  ["plugin:fixture", "index-invalid-name"],
  ["index:missing", "index-missing"],
])("refuses unrelated reference %s", async (other, kind) => {
  const { bytes, entry } = await fixture();
  expect(
    await Effect.runPromise(Effect.flip(inspectReviewedNpm(indexDocument(entry), other, bytes))),
  ).toMatchObject({ kind });
});

test("separates a missing directory from a missing manifest in the selected directory", async () => {
  const { bytes, entry } = await fixture({ "package/empty/files/note": "example" });
  const reject = (subdir: string) =>
    Effect.runPromise(
      Effect.flip(
        inspectReviewedNpm(indexDocument({ ...entry, locator: { ...entry.locator, subdir } }), ref, bytes),
      ),
    );
  expect(await reject("absent")).toMatchObject({ _tag: "TemplateSourceError", kind: "index-mismatch" });
  expect(await reject("empty")).toMatchObject({ _tag: "TemplateManifestError" });
});
