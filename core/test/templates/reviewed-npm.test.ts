import { expect, test } from "bun:test";
import { join, resolve } from "node:path";
import { templateRunnableDigest } from "@lando/engine/templates/consent-policy";
import { compileTemplateDeclarations, parseTemplateSource } from "@lando/scaffold/template";
import { Effect, Result } from "effect";
import { makeProcessTestDir } from "../../../scripts/test-preload-teardown.ts";
import { inspectReviewedNpm } from "../../src/cli/templates/reviewed-npm.ts";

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

const fixture = async (overrides: Record<string, string> = {}) => {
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
  files: ["a.txt", "z.txt"].map((path) => ({ path, action: "copy" })),
  runnableDigest,
});

test("inspects a reviewed exact npm package entirely from local bytes", async () => {
  const { bytes, entry } = await fixture();
  expect(await Effect.runPromise(inspectReviewedNpm(indexDocument(entry), ref, bytes))).toEqual(
    expected(entry.locator),
  );
});

const review = async (document: string, bytes: Uint8Array) => {
  const cwd = makeProcessTestDir("reviewed-npm-");
  const indexPath = join(cwd, "index.json");
  const archivePath = join(cwd, "package.tgz");
  await Promise.all([Bun.write(indexPath, document), Bun.write(archivePath, bytes)]);
  const script = resolve(import.meta.dir, "../../../scripts/check-reviewed-npm.ts");
  const child = Bun.spawn([process.execPath, "run", script, indexPath, ref, archivePath], {
    cwd,
    env: {
      HOME: cwd,
      USERPROFILE: cwd,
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
  return { exitCode, stdout, stderr };
};

test("reviews an index entry with the offline npm review script", async () => {
  const { bytes, entry } = await fixture();
  const { exitCode, stdout, stderr } = await review(indexDocument(entry), bytes);
  expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" });
  expect(JSON.parse(stdout)).toEqual(expected(entry.locator));
});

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
  for (const document of [
    "{",
    indexDocument({ ...entry, kind: "recipe" }),
    indexDocument({ ...entry, locator: { ...entry.locator, subdir: "missing" } }),
  ]) {
    expect((await Effect.runPromiseExit(inspectReviewedNpm(document, ref, bytes)))._tag).toBe("Failure");
  }
});

test.each([
  ["unsupported steps", { "package/template.yml": manifest.replace("files: {}", "message: synthetic") }],
  ["ambiguous output paths", { "package/files/A.txt": "different case\n" }],
])("rejects %s even when the tarball integrity matches", async (_label, overrides) => {
  const { bytes, entry } = await fixture(overrides);
  expect((await Effect.runPromiseExit(inspectReviewedNpm(indexDocument(entry), ref, bytes)))._tag).toBe(
    "Failure",
  );
});

test("captures only the exact reviewed subdirectory and binds file changes to the tarball pin", async () => {
  const nested = (content: string) =>
    fixture({
      "package/examples/site/template.yml": manifest,
      "package/examples/site/files/page.tmpl": content,
      "package/examples/site-extra/files/ignored": "sibling",
    });
  const original = await nested("one");
  const changed = await nested("two");
  const document = (entry: typeof original.entry) =>
    indexDocument({ ...entry, locator: { ...entry.locator, subdir: "examples/site" } });
  const preview = (entry: typeof original.entry, bytes: Uint8Array) =>
    inspectReviewedNpm(document(entry), ref, bytes);
  const first = await Effect.runPromise(preview(original.entry, original.bytes));
  expect(first.files).toEqual([{ path: "page", action: "render" }]);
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
