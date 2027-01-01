import { expect, test } from "bun:test";
import { readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { httpJsonFetchEffect } from "@lando/engine/services/json-fetch";
import { templateRunnableDigest } from "@lando/engine/templates/consent-policy";
import { layerWith } from "@lando/http-client/live";
import { createBufferedRendererIO } from "@lando/renderer/io";
import { compileTemplateDeclarations, parseTemplateSource } from "@lando/scaffold/template";
import { sha256Hex } from "@lando/sdk/digest";
import { OnlineAcquisition } from "@lando/sdk/services";
import { withTestSources } from "@lando/source-acquisition/testing";
import { Effect, Result, Scope } from "effect";
import { makeProcessTestDir } from "../../../scripts/test-preload-teardown.ts";
import { acquireReviewedNpm, inspectReviewedNpm } from "../../src/cli/templates/reviewed-npm.ts";
import { bindReviewedNpmIntake } from "../../src/cli/templates/reviewed-npm-routes.ts";
import { defaultNpmRegistryClient } from "../../src/recipes/npm-registry-client.ts";
import { parseNpmRegistryConfig } from "../../src/recipes/npm-registry-config.ts";
import { CliInvocation } from "../../src/runtime/invocation-context.ts";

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

type Receiver = Parameters<typeof bindReviewedNpmIntake>[4];
const recordReceiver =
  (record: (url: string, limit: number) => { status: number; bytes: Uint8Array }): Receiver =>
  (url, limit, claim) =>
    Effect.sync(() => {
      if (!claim(url)) throw new Error("Unexpected synthetic route refusal");
      return record(url, limit);
    });

const routeFixture = async () => {
  const { entry, bytes } = await fixture();
  const document = indexDocument(entry);
  const registry = "https://registry.example.test:8443/team/";
  const metadataUrl = `${registry}@fixture%2freviewed`;
  const tarball = "https://archives.example.test/releases/starter.tgz";
  const integrity = `sha512-${new Bun.CryptoHasher("sha512").update(bytes).digest("base64")}`;
  const row = { name, version, dist: { tarball, integrity } };
  const metadata = JSON.stringify({ name, versions: { [version]: row } });
  const encoder = new TextEncoder();
  const authority = {
    indexDigest: sha256Hex(document),
    ref,
    registry,
    metadataUrl,
    tarball,
    signal: new AbortController().signal,
  };
  const owner = {
    cwd: "/synthetic",
    env: {},
    io: createBufferedRendererIO(),
    setExitCode: () => undefined,
  };
  const calls: Array<[string, number]> = [];
  const record = (url: string, maxBytes: number) => {
    calls.push([url, maxBytes]);
    return { status: 200, bytes: url === metadataUrl ? encoder.encode(metadata) : bytes };
  };
  const config = parseNpmRegistryConfig(`@fixture:registry=${registry}`, {}, "/synthetic/npmrc");
  return {
    authority,
    bytes,
    document,
    row,
    metadata,
    owner,
    calls,
    record,
    receive: recordReceiver(record),
    config,
  };
};

test("consumes a bounded reviewed route pair once and retains independently verified files", async () => {
  const route = await routeFixture();
  await Effect.runPromise(
    Effect.gen(function* () {
      const intake = bindReviewedNpmIntake(
        route.owner,
        yield* Effect.scope,
        route.config,
        route.authority,
        route.receive,
      );
      const read = intake(route.document, ref);
      const approved = route.authority.tarball;
      route.authority.tarball = "https://changed.example.test/changed.tgz";
      const acquired = yield* read;
      route.authority.tarball = approved;
      route.bytes.fill(0);
      expect(acquired.runnableDigest).toBe(runnableDigest);
      expect(yield* Effect.forEach(acquired.files, (file) => file.read)).toEqual(
        ["a\n", "z\n"].map((value) => new TextEncoder().encode(value)),
      );
      expect(yield* Effect.flip(read)).toMatchObject({ _tag: "TemplateSourceError" });
    }).pipe(Effect.scoped, Effect.provideService(CliInvocation, route.owner)),
  );
  expect(route.calls).toEqual([
    [route.authority.metadataUrl, 4 * 1024 * 1024],
    [route.authority.tarball, 16 * 1024 * 1024],
  ]);
});

test("refuses missing or mismatched route authority and stale invocation ownership before dispatch", async () => {
  const route = await routeFixture();
  const { authority, receive, document, owner } = route;
  await Effect.runPromise(
    Effect.gen(function* () {
      for (const [approval, input, selection] of [
        [undefined, document, ref],
        [authority, `${document}\n`, ref],
        [authority, document, "index:other"],
        [authority, document.replace(version, "1.2.4"), ref],
        [authority, document.replace(runnableDigest, "0".repeat(64)), ref],
        [{ ...authority, signal: AbortSignal.abort() }, document, ref],
        [{ ...authority, tarball: `${authority.tarball}?query` }, document, ref],
        [{ ...authority, metadataUrl: `${authority.metadataUrl}?extra=1` }, document, ref],
        [{ ...authority, tarball: authority.tarball.replace("https:", "http:") }, document, ref],
      ] as const) {
        const intake = bindReviewedNpmIntake(owner, yield* Effect.scope, route.config, approval, receive);
        expect(yield* Effect.flip(intake(input, selection))).toMatchObject({ _tag: "TemplateSourceError" });
      }
      const intake = bindReviewedNpmIntake(owner, yield* Effect.scope, route.config, authority, receive);
      const use = () => Effect.flip(intake(document, ref));
      expect(yield* use().pipe(Effect.provideService(CliInvocation, { ...owner }))).toMatchObject({
        _tag: "TemplateSourceError",
      });
      expect(yield* use().pipe(Effect.scoped)).toMatchObject({ _tag: "TemplateSourceError" });
      const other = parseNpmRegistryConfig("registry=https://other.example.test/", {}, "/synthetic/npmrc");
      const mismatch = bindReviewedNpmIntake(owner, yield* Effect.scope, other, authority, receive);
      expect(yield* Effect.flip(mismatch(document, ref))).toMatchObject({ _tag: "TemplateSourceError" });
      for (const protectedUrl of [authority.metadataUrl, authority.tarball]) {
        const protectedConfig = {
          registryFor: route.config.registryFor,
          credentialFor: (url: string) =>
            url === protectedUrl ? { kind: "bearer" as const, token: "", authorization: "" } : undefined,
        };
        const blocked = bindReviewedNpmIntake(
          owner,
          yield* Effect.scope,
          protectedConfig,
          authority,
          receive,
        );
        expect(yield* Effect.flip(blocked(document, ref))).toMatchObject({ _tag: "TemplateSourceError" });
      }
      const closed = yield* Effect.scoped(Effect.scope);
      const stale = bindReviewedNpmIntake(owner, closed, route.config, authority, receive);
      expect(
        yield* Effect.flip(stale(document, ref)).pipe(Effect.provideService(Scope.Scope, closed)),
      ).toMatchObject({ _tag: "TemplateSourceError" });
    }).pipe(Effect.scoped, Effect.provideService(CliInvocation, owner)),
  );
  expect(
    await Effect.runPromise(
      Effect.gen(function* () {
        const intake = bindReviewedNpmIntake(owner, yield* Effect.scope, route.config, authority, receive);
        return yield* Effect.flip(intake(document, ref));
      }).pipe(Effect.scoped),
    ),
  ).toMatchObject({ _tag: "TemplateSourceError" });
  expect(route.calls).toEqual([]);
});

test("stops after metadata when cancelled, redirected, oversized, ambiguous, or inconsistent with the pin", async () => {
  const route = await routeFixture();
  const { metadata, row, authority, owner } = route;
  const packument = (dist: typeof row.dist) =>
    JSON.stringify({ name, versions: { [version]: { ...row, dist } } });
  const encoder = new TextEncoder();
  for (const [status, body, cancel] of [
    [302, metadata, false],
    [429, metadata, false],
    [200, metadata.replace(version, "1.2.4"), false],
    [200, undefined, false],
    [200, metadata, true],
    [200, metadata.replace('{"name":', '{"name":"other","name":'), false],
    [200, packument({ ...row.dist, tarball: "https://other.example.test/archive.tgz" }), false],
    [200, packument({ ...row.dist, integrity: row.dist.integrity.replace(/sha512-./, "sha512-!") }), false],
    [200, packument({ ...row.dist, integrity: `sha512-${"A".repeat(86)}==` }), false],
  ] as const) {
    const abort = new AbortController();
    const calls: string[] = [];
    await Effect.runPromise(
      Effect.gen(function* () {
        const intake = bindReviewedNpmIntake(
          owner,
          yield* Effect.scope,
          route.config,
          { ...authority, signal: abort.signal },
          recordReceiver((url, maxBytes) => {
            calls.push(url);
            if (cancel) abort.abort();
            return {
              status,
              bytes: body === undefined ? new Uint8Array(maxBytes + 1) : encoder.encode(body),
            };
          }),
        );
        expect(yield* Effect.flip(intake(route.document, ref))).toMatchObject({
          _tag: "TemplateSourceError",
        });
      }).pipe(Effect.scoped, Effect.provideService(CliInvocation, owner)),
    );
    expect(calls).toEqual([authority.metadataUrl]);
  }
});

test.each(["changed", "oversized", "redirected"] as const)(
  "refuses a %s archive without retrying the route pair",
  async (failure) => {
    const route = await routeFixture();
    if (failure === "changed") route.bytes.fill(0);
    await Effect.runPromise(
      Effect.gen(function* () {
        const intake = bindReviewedNpmIntake(
          route.owner,
          yield* Effect.scope,
          route.config,
          route.authority,
          recordReceiver((url, limit) => {
            const response = route.record(url, limit);
            if (url !== route.authority.tarball) return response;
            if (failure === "oversized") return { status: 200, bytes: new Uint8Array(limit + 1) };
            if (failure === "redirected") return { ...response, status: 307 };
            return response;
          }),
        );
        for (let attempt = 0; attempt < 2; attempt++) {
          expect(yield* Effect.flip(intake(route.document, ref))).toMatchObject({
            _tag: "TemplateSourceError",
          });
        }
      }).pipe(Effect.scoped, Effect.provideService(CliInvocation, route.owner)),
    );
    expect(route.calls.map(([url]) => url)).toEqual([route.authority.metadataUrl, route.authority.tarball]);
  },
);

// Exercise the byte receiver with inert responses only. There is no default HTTP client.
const syntheticReceiver =
  (respond: (url: string, limit: number) => Response, beforeDispatch: () => void = () => {}): Receiver =>
  (url, maxBytes, claim) => {
    const forbidden = async (): Promise<never> => {
      throw new Error("Unexpected transport");
    };
    const client = layerWith({
      env: {},
      systemCaPems: () => [],
      singleHop: true,
      direct: forbidden,
      lookup: forbidden,
      fetch: Object.assign(
        async (input: Parameters<typeof fetch>[0], init?: BunFetchRequestInit) => {
          const destination = String(input);
          const headers = new Headers(init?.headers);
          if (
            init?.method !== "GET" ||
            init.redirect !== "manual" ||
            headers.has("authorization") ||
            headers.has("cookie") ||
            headers.has("proxy-authorization")
          )
            return forbidden();
          beforeDispatch();
          if (!claim(destination)) return forbidden();
          return respond(destination, maxBytes);
        },
        {
          preconnect: () => {
            throw new Error("Unexpected preconnect");
          },
        },
      ),
    });
    return httpJsonFetchEffect(url, { maxBytes, redirect: "error" }).pipe(
      Effect.provideService(OnlineAcquisition, false),
      Effect.provide(client),
    );
  };

const streamIntake = (route: Awaited<ReturnType<typeof routeFixture>>, receive: Receiver) =>
  Effect.gen(function* () {
    const intake = bindReviewedNpmIntake(
      route.owner,
      yield* Effect.scope,
      route.config,
      route.authority,
      receive,
    );
    return yield* intake(route.document, ref);
  }).pipe(
    Effect.scoped,
    Effect.provideService(CliInvocation, route.owner),
    Effect.provideService(OnlineAcquisition, true),
  );

test("retains original metadata and archive bytes across reused streamed views", async () => {
  const route = await routeFixture();
  const scratch = new Uint8Array(64);
  const receive = syntheticReceiver((url, limit) => {
    const { bytes } = route.record(url, limit);
    let offset = 0;
    return new Response(
      new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            const chunk = bytes.subarray(offset, offset + scratch.length);
            scratch.set(chunk);
            offset += chunk.length;
            controller.enqueue(scratch.subarray(0, chunk.length));
            if (offset === bytes.length) controller.close();
          },
        },
        { highWaterMark: 0 },
      ),
    );
  });
  const acquired = await Effect.runPromise(streamIntake(route, receive));
  scratch.fill(0);
  route.bytes.fill(0);
  expect(route.calls.map(([url]) => url)).toEqual([route.authority.metadataUrl, route.authority.tarball]);
  expect(await Effect.runPromise(Effect.forEach(acquired.files, (file) => file.read))).toEqual(
    ["a\n", "z\n"].map((value) => new TextEncoder().encode(value)),
  );
});

test.each(["metadata", "archive"] as const)(
  "cancels an oversized %s stream at the first excess chunk",
  async (phase) => {
    const route = await routeFixture();
    let pulls = 0;
    let cancelled = false;
    const receive = syntheticReceiver((url, limit) => {
      if (phase === "archive" && url === route.authority.metadataUrl) return new Response(route.metadata);
      return new Response(
        new ReadableStream<Uint8Array>(
          {
            pull(controller) {
              pulls++;
              controller.enqueue(new Uint8Array(pulls === 1 ? limit : 1));
            },
            cancel() {
              cancelled = true;
            },
          },
          { highWaterMark: 0 },
        ),
        { headers: { "content-length": "1" } },
      );
    });
    expect(await Effect.runPromise(Effect.flip(streamIntake(route, receive)))).toMatchObject({
      _tag: "TemplateSourceError",
    });
    expect(pulls).toBe(2);
    expect(cancelled).toBe(true);
  },
);

test.each(["revoked", "registry changed", "credential appeared", "redirect", "retry"] as const)(
  "prevents synthetic archive fallback when %s",
  async (reason) => {
    const route = await routeFixture();
    const abort = new AbortController();
    route.authority.signal = abort.signal;
    let attempts = 0;
    const receive = syntheticReceiver(
      (url, limit) => {
        const { bytes } = route.record(url, limit);
        if (url === route.authority.metadataUrl) return new Response(bytes);
        return new Response(null, {
          status: reason === "retry" ? 429 : 302,
          headers: { location: "https://other.example.test/" },
        });
      },
      () => {
        if (++attempts === 2) {
          if (reason === "revoked") abort.abort();
          if (reason === "credential appeared")
            Object.assign(route.config, {
              credentialFor: () => ({ kind: "bearer", token: "", authorization: "" }),
            });
          if (reason === "registry changed")
            Object.assign(route.config, { registryFor: () => "https://other.example.test/" });
        }
      },
    );
    expect(await Effect.runPromise(Effect.flip(streamIntake(route, receive)))).toMatchObject({
      _tag: "TemplateSourceError",
    });
    expect(attempts).toBe(2);
    expect(route.calls.length).toBe(reason === "retry" || reason === "redirect" ? 2 : 1);
  },
);

test("revoking a route during a stalled body cancels the stream without archive dispatch", async () => {
  const route = await routeFixture();
  const abort = new AbortController();
  route.authority.signal = abort.signal;
  let cancelled = false;
  let pulls = 0;
  const receive = syntheticReceiver((url, limit) => {
    route.record(url, limit);
    return new Response(
      new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            if (++pulls === 1) controller.enqueue(new Uint8Array([123]));
            else abort.abort();
          },
          cancel() {
            cancelled = true;
          },
        },
        { highWaterMark: 0 },
      ),
    );
  });
  expect(await Effect.runPromise(Effect.flip(streamIntake(route, receive)))).toMatchObject({
    _tag: "TemplateSourceError",
  });
  expect(pulls).toBe(2);
  expect(cancelled).toBe(true);
  expect(route.calls.map(([url]) => url)).toEqual([route.authority.metadataUrl]);
});

test.each(["missing", "wrong", "receiver error"] as const)(
  "refuses invalid route claims and sanitizes failures (%s)",
  async (reason) => {
    const route = await routeFixture();
    const claims: boolean[] = [];
    let late: (() => boolean) | undefined;
    const receive: Receiver = (url, limit, claim) => {
      late = () => claim(url);
      if (reason === "receiver error") throw new Error("synthetic marker");
      if (reason === "wrong") {
        claims.push(claim(route.authority.tarball), claim(url));
      }
      return Effect.succeed(route.record(url, limit));
    };
    const error = await Effect.runPromise(Effect.flip(streamIntake(route, receive)));
    expect(error).toMatchObject({ _tag: "TemplateSourceError" });
    expect(error.message).not.toContain("synthetic marker");
    expect(claims).toEqual(reason === "wrong" ? [false, false] : []);
    expect(late?.()).toBe(false);
  },
);
