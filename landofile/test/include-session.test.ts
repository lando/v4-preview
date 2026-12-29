import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Result } from "effect";
import { resolveLandofileIncludes } from "../src/includes.ts";
import { AuthorizeProjectEnvironment } from "../src/ports.ts";
import { loadAuthoredDocuments } from "../src/root-compile.ts";
import { loadLandofileFile, loadLandofileLayers, validateLandofileReplacement } from "../src/service.ts";
import { isIncludeLockKey, makeTestLandofilePorts, makeTestLandofileStateStore } from "./support.ts";

let root = "";
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "lando-include-session-"));
});
afterEach(() => rm(root, { recursive: true, force: true }));

const includes = [{ source: "github:acme/shared", path: "fragment.yml", version: "main" }];
const source = "includes:\n  - source: github:acme/shared\n    path: fragment.yml\n    version: main\n";
const fixture = () => {
  const acquisitions: string[] = [];
  const publications: string[] = [];
  const cacheRoot = join(root, "cache");
  const store = makeTestLandofileStateStore(cacheRoot);
  const basePorts = makeTestLandofilePorts(cacheRoot);
  return {
    acquisitions,
    publications,
    includePublications: () => publications.filter(isIncludeLockKey),
    inputs: {
      templates: { modules: [] },
      stateStore: {
        ...store,
        withLock: <A, E, R>(key: string, body: Effect.Effect<A, E, R>) =>
          Effect.flatMap(Effect.context<R>(), (context) => {
            publications.push(key);
            return store.withLock(key, Effect.provide(body, context));
          }),
      },
      ports: {
        ...basePorts,
        sources: {
          ...basePorts.sources,
          git: {
            fetch: async ({ dest }: { readonly dest: string }) => {
              const revision = (acquisitions.length === 0 ? "a" : "b").repeat(40);
              acquisitions.push(revision);
              await mkdir(dest, { recursive: true });
              await writeFile(
                join(dest, "fragment.yml"),
                `services:\n  web:\n    image: alpine:${acquisitions.length}\n`,
              );
              await writeFile(join(dest, "other.yml"), "services:\n  database:\n    image: postgres:17\n");
              return { commit: revision };
            },
          },
        },
      },
    },
  };
};

test("does not publish a successful remote proposal when an independent local include fails (#1646)", async () => {
  const { inputs, acquisitions, includePublications } = fixture();
  const file = join(root, ".lando.yml");
  await writeFile(file, `name: aggregate\n${source}  - ./missing.yml\n`);
  const error = await Effect.runPromise(Effect.flip(loadLandofileLayers(root, file, inputs)));
  expect(error._tag).toBe("LandofileIncludeError");
  expect(acquisitions).toEqual(["a".repeat(40)]);
  expect(includePublications()).toEqual([]);
  expect(await Bun.file(join(root, ".lando.lock.yml")).exists()).toBe(false);
});

test.each([
  ["github:acme/shared", "version", "'{{ env.REVIEW_INCLUDE_REF }}'", "main"],
  ["github:acme/shared", "when", "'{{ boolean(env.REVIEW_INCLUDE_REF) }}'", "true"],
  ["npm:@acme/shared", "version", "'{{ env.REVIEW_INCLUDE_REF }}'", "1.0.0"],
] as const)(
  "asks before acquiring %s when its %s reads a variable",
  async (remote, field, expression, value) => {
    const { inputs, acquisitions, includePublications } = fixture();
    const file = join(root, ".lando.yml");
    await writeFile(
      file,
      `name: review-include\nincludes:\n  - source: '${remote}'\n    path: fragment.yml\n    ${field}: ${expression}\n`,
    );
    const error = await Effect.runPromise(
      Effect.flip(
        loadLandofileLayers(root, file, {
          ...inputs,
          templates: {
            modules: [],
            context: { bootstrapLevel: "app", scope: "landofile", env: { REVIEW_INCLUDE_REF: value } },
          },
        }),
      ),
    );
    expect(error).toMatchObject({
      _tag: "HostApprovalRequiredError",
      items: [{ kind: "environment", path: ["includes", 0, field] }],
    });
    expect(acquisitions).toEqual([]);
    expect(includePublications()).toEqual([]);
  },
);

test("asks before acquiring an include of a Landofile that Lando was handed", async () => {
  const { inputs, acquisitions } = fixture();
  const file = join(root, ".lando.yml");
  const value = {
    name: "handed",
    includes: [
      { source: "github:acme/shared", path: "fragment.yml", version: "{{ env.REVIEW_INCLUDE_REF }}" },
    ],
  };
  const error = await Effect.runPromise(
    Effect.flip(
      loadAuthoredDocuments(
        [{ file, value }],
        { appRoot: root, file },
        {
          ...inputs,
          templates: {
            modules: [],
            context: { bootstrapLevel: "app", scope: "landofile", env: { REVIEW_INCLUDE_REF: "main" } },
          },
        },
      ),
    ),
  );
  expect(error).toMatchObject({ _tag: "HostApprovalRequiredError", items: [{ kind: "environment" }] });
  expect(acquisitions).toEqual([]);
});

test("a remote include's own include asks for the variable it reads and for the parent's", async () => {
  const { inputs } = fixture();
  const file = join(root, ".lando.yml");
  await writeFile(
    file,
    "name: nested\nincludes:\n  - source: github:acme/shared\n    path: fragment.yml\n    version: '{{ env.PARENT_REF }}'\n",
  );
  const git = {
    fetch: async ({ dest }: { readonly dest: string }) => {
      await mkdir(dest, { recursive: true });
      await writeFile(join(dest, "fragment.yml"), "includes:\n  - './{{ env.CHILD_FILE }}.yml'\n");
      await writeFile(join(dest, "child.yml"), "services:\n  web:\n    image: alpine:3.22\n");
      return { commit: "a".repeat(40) };
    },
  };
  const asked: string[] = [];
  await Effect.runPromise(
    loadLandofileLayers(root, file, {
      ...inputs,
      ports: { ...inputs.ports, sources: { ...inputs.ports.sources, git } },
      templates: {
        modules: [],
        context: {
          bootstrapLevel: "app",
          scope: "landofile",
          env: { PARENT_REF: "main", CHILD_FILE: "child" },
        },
      },
    }).pipe(
      Effect.provideService(AuthorizeProjectEnvironment, ({ reads }) =>
        Effect.sync(() => void asked.push(...reads.map(({ name }) => name))),
      ),
    ),
  );
  expect(asked[0]).toBe("PARENT_REF");
  expect(new Set(asked)).toEqual(new Set(["PARENT_REF", "CHILD_FILE"]));
});

test.each(["load", "candidate"] as const)(
  "read-only %s never acquires or publishes an unpinned remote include",
  async (entry) => {
    const { inputs, acquisitions, includePublications } = fixture();
    const file = join(root, ".lando.yml");
    const content = `name: preview\n${source}`;
    await writeFile(file, content);
    const readOnly = { ...inputs, readOnly: true };
    const result =
      entry === "load"
        ? await Effect.runPromise(loadLandofileLayers(root, file, readOnly).pipe(Effect.result))
        : await Effect.runPromise(
            validateLandofileReplacement({ appRoot: root, targetFile: file, content }, readOnly).pipe(
              Effect.result,
            ),
          );
    expect(result._tag).toBe("Failure");
    expect(acquisitions).toEqual([]);
    expect(includePublications()).toEqual([]);
    expect(await Bun.file(join(root, ".lando.lock.yml")).exists()).toBe(false);
    // App tree stays without lock; session may create a lease/cache dir under cacheRoot.
    expect(await Bun.file(file).text()).toBe(content);
  },
);

test.each([false, true])(
  "shares provisional revisions across candidate layers without attempting publication (invalid=%s)",
  async (invalid) => {
    // Given: both layers request the same moving source, without an existing pin.
    const { inputs, acquisitions, includePublications } = fixture();
    await writeFile(join(root, ".lando.yml"), "name: original\n");
    await writeFile(join(root, ".lando.local.yml"), `${source}${invalid ? "provider: 3\n" : ""}`);
    // When
    const result = await Effect.runPromise(
      validateLandofileReplacement(
        { appRoot: root, targetFile: join(root, ".lando.yml"), content: `name: candidate\n${source}` },
        inputs,
      ).pipe(Effect.result),
    );
    // Then: the second layer cannot acquire a different moving revision.
    expect(acquisitions).toEqual(["a".repeat(40)]);
    expect(Result.isFailure(result)).toBe(invalid);
    expect(includePublications()).toEqual([]);
    expect(await Bun.file(join(root, ".lando.lock.yml")).exists()).toBe(false);
  },
);

test.each(["load", "candidate"] as const)(
  "rejects cross-layer selector conflicts during %s",
  async (entry) => {
    // Given
    const { inputs, acquisitions, includePublications } = fixture();
    const file = join(root, ".lando.yml");
    const content = `name: conflict\n${source}`;
    await writeFile(file, content);
    await writeFile(
      join(root, ".lando.local.yml"),
      "includes:\n  - source: github:acme/shared@next\n    path: ./fragment.yml\n",
    );
    // When
    const result =
      entry === "load"
        ? await Effect.runPromise(loadLandofileLayers(root, file, inputs).pipe(Effect.result))
        : await Effect.runPromise(
            validateLandofileReplacement({ appRoot: root, targetFile: file, content }, inputs).pipe(
              Effect.result,
            ),
          );
    // Then
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: {
        _tag: "LandofileIncludeError",
        kind: "source-unresolved",
        source: "github:acme/shared/fragment.yml",
      },
    });
    expect(acquisitions).toEqual(["a".repeat(40)]);
    expect(includePublications()).toEqual([]);
    expect(await Bun.file(join(root, ".lando.lock.yml")).exists()).toBe(false);
  },
);

test("reuses a normalized same-version request across ordinary root layers", async () => {
  // Given
  const { inputs, acquisitions, includePublications } = fixture();
  const file = join(root, ".lando.yml");
  await writeFile(file, `name: reused\n${source}`);
  await writeFile(
    join(root, ".lando.local.yml"),
    "includes:\n  - source: github:acme/shared@main\n    path: ./fragment.yml\n",
  );
  // When
  const compiled = await Effect.runPromise(loadLandofileLayers(root, file, inputs));
  // Then
  expect(compiled.document.services).toMatchObject({ web: { image: "alpine:1" } });
  expect(acquisitions).toEqual(["a".repeat(40)]);
  expect(includePublications()).toHaveLength(1);
});

test.each([
  { version: "main", revision: "a", acquired: 1, published: 1 },
  { version: "next", revision: "b", acquired: 2, published: 2 },
])("shares the requested $version revision across layers with an existing pin", async (expected) => {
  // Given: a persisted main pin from an earlier invocation.
  const { inputs, acquisitions, includePublications } = fixture();
  const file = join(root, ".lando.yml");
  await writeFile(file, `name: pinned\n${source}`);
  await Effect.runPromise(loadLandofileLayers(root, file, inputs));
  const request = source.replace("version: main", `version: ${expected.version}`);
  await writeFile(file, `name: pinned\n${request}`);
  await writeFile(join(root, ".lando.local.yml"), request);
  // When
  const compiled = await Effect.runPromise(loadLandofileLayers(root, file, inputs));
  // Then: matching pins are retained; changed selectors acquire and publish only once.
  expect(compiled.document.services).toMatchObject({ web: { image: `alpine:${expected.acquired}` } });
  expect(acquisitions).toHaveLength(expected.acquired);
  expect(includePublications()).toHaveLength(expected.published);
  expect(Bun.YAML.parse(await Bun.file(join(root, ".lando.lock.yml")).text())).toMatchObject({
    includes: [
      {
        source: "github:acme/shared/fragment.yml",
        version: expected.version,
        resolved: expected.revision.repeat(40),
      },
    ],
  });
});

test.each([
  { remote: "github:acme/shared", path: "other.yml" },
  { remote: "github:acme/independent", path: "fragment.yml" },
])("allows independent source/path versions across layers: %s", async ({ remote, path }) => {
  // Given
  const { inputs, acquisitions, includePublications } = fixture();
  const file = join(root, ".lando.yml");
  await writeFile(file, `name: independent\n${source}`);
  await writeFile(
    join(root, ".lando.local.yml"),
    `includes:\n  - source: ${remote}@next\n    path: ${path}\n`,
  );
  // When
  await Effect.runPromise(loadLandofileLayers(root, file, inputs));
  // Then
  expect(acquisitions).toEqual(["a".repeat(40), "b".repeat(40)]);
  expect(includePublications()).toHaveLength(1);
  expect(Bun.YAML.parse(await Bun.file(join(root, ".lando.lock.yml")).text())).toMatchObject({
    includes: expect.arrayContaining([
      {
        source: "github:acme/shared/fragment.yml",
        version: "main",
        resolved: "a".repeat(40),
        checksum: expect.any(String),
      },
      {
        source: `${remote}/${path}`,
        version: "next",
        resolved: "b".repeat(40),
        checksum: expect.any(String),
      },
    ]),
  });
});

for (const entry of ["root", "file", "authored", "direct"] as const) {
  test.each([false, true])(
    `${entry} publishes pins only after valid finalization (invalid=%s)`,
    async (invalid) => {
      // Given: acquisition succeeds, but the effective runtime can still be invalid.
      const { inputs, includePublications } = fixture();
      const file = join(root, ".lando.yml");
      const value = { name: "publication", includes, ...(invalid ? { provider: 3 } : {}) };
      await writeFile(file, `name: publication\n${source}${invalid ? "provider: 3\n" : ""}`);
      const load = () => {
        switch (entry) {
          case "root":
            return loadLandofileLayers(root, file, inputs);
          case "file":
            return loadLandofileFile(file, undefined, inputs);
          case "authored":
            return loadAuthoredDocuments([{ file, value }], { appRoot: root, file }, inputs);
          case "direct":
            return resolveLandofileIncludes({ landofile: value, appRoot: root, ...inputs });
        }
      };
      // When
      const result = await Effect.runPromise(load().pipe(Effect.result));
      // Then
      expect(Result.isFailure(result)).toBe(invalid);
      expect(includePublications()).toHaveLength(invalid ? 0 : 1);
      expect(await Bun.file(join(root, ".lando.lock.yml")).exists()).toBe(!invalid);
    },
  );
}
