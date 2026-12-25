import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { StateStoreShape } from "@lando/sdk/services";
import type { GitTransport } from "@lando/source-acquisition";
import { Effect, Schema } from "effect";
import { loadLandofileLayers } from "../src/service.ts";
import { resolveAuthoredDocument, updateAuthoredIncludes } from "./include-pipeline.ts";
import { makeTestLandofilePorts, makeTestLandofileStateStore } from "./support.ts";

const Lease = Schema.Struct({
  keys: Schema.Array(Schema.Struct({ kind: Schema.Literal("git"), commit: Schema.String })),
});
test.each(["direct", "layers", "update"] as const)(
  "%s holds one source lease through lock publication",
  async (mode) => {
    const root = await mkdtemp(join(tmpdir(), "lando-include-lease-"));
    const cacheRoot = join(root, "cache");
    const observations: { leases: number; commits: readonly string[] }[] = [];
    const underlying = makeTestLandofileStateStore(cacheRoot);
    const stateStore: StateStoreShape = {
      ...underlying,
      open: (spec) =>
        underlying.open(spec).pipe(
          Effect.map((bucket) => ({
            ...bucket,
            set: (value) =>
              Effect.gen(function* () {
                if (spec.key === ".lando.lock.yml") {
                  const files = yield* Effect.promise(() => readdir(join(cacheRoot, "sources", ".leases")));
                  const leases = yield* Effect.promise(() =>
                    Promise.all(
                      files.map(async (file) =>
                        Schema.decodeUnknownSync(Schema.fromJsonString(Lease))(
                          await Bun.file(join(cacheRoot, "sources", ".leases", file)).text(),
                        ),
                      ),
                    ),
                  );
                  observations.push({
                    leases: files.length,
                    commits: leases.flatMap((lease) => lease.keys.map((key) => key.commit)).sort(),
                  });
                }
                yield* bucket.set(value);
              }),
          })),
        ),
    };
    const git: GitTransport = {
      fetch: async ({ url, dest }) => {
        const name = url.includes("/base.git") ? "base" : "canonical";
        await mkdir(dest, { recursive: true });
        await writeFile(join(dest, "fragment.yml"), `services:\n  ${name}:\n    image: alpine\n`);
        return { commit: (name === "base" ? "a" : "b").repeat(40) };
      },
    };
    const ports = makeTestLandofilePorts(cacheRoot, cacheRoot, { git });
    const entries = ["base", "canonical"].map((repo) => ({
      source: `github:acme/${repo}`,
      path: "fragment.yml",
    }));
    try {
      switch (mode) {
        case "direct":
          await Effect.runPromise(
            resolveAuthoredDocument({
              appRoot: root,
              cacheRoot,
              ports,
              stateStore,
              landofile: { name: "lease", includes: entries },
            }),
          );
          break;
        case "update":
          await Effect.runPromise(
            updateAuthoredIncludes({
              appRoot: root,
              cacheRoot,
              ports,
              stateStore,
              landofile: { name: "lease", includes: entries },
            }),
          );
          break;
        case "layers":
          await writeFile(
            join(root, ".lando.base.yml"),
            "includes:\n  - source: github:acme/base\n    path: fragment.yml\n",
          );
          await writeFile(
            join(root, ".lando.yml"),
            "name: lease\nincludes:\n  - source: github:acme/canonical\n    path: fragment.yml\n",
          );
          await Effect.runPromise(
            loadLandofileLayers(root, join(root, ".lando.yml"), {
              ports,
              stateStore,
              templates: { modules: [] },
            }),
          );
          break;
        default: {
          const exhaustive: never = mode;
          return exhaustive;
        }
      }
      expect(observations).toEqual([{ leases: 1, commits: ["a".repeat(40), "b".repeat(40)] }]);
      expect(await readdir(join(cacheRoot, "sources", ".leases"))).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

test("read-only loading of a local include creates neither a source cache nor a lockfile", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-local-include-read-only-"));
  try {
    const cache = join(root, "cache");
    const file = join(root, ".lando.yml");
    const landofile = "name: inspection\nincludes:\n  - ./fragment.yml\n";
    const fragment = "services:\n  web:\n    image: alpine\n";
    await writeFile(file, landofile);
    await writeFile(join(root, "fragment.yml"), fragment);
    const loaded = await Effect.runPromise(
      loadLandofileLayers(root, file, {
        readOnly: true,
        ports: makeTestLandofilePorts(cache),
        stateStore: makeTestLandofileStateStore(cache),
        templates: { modules: [] },
      }),
    );
    expect(loaded.document.services).toMatchObject({ web: { image: "alpine" } });
    expect((await readdir(root)).sort()).toEqual([".lando.yml", "fragment.yml"]);
    expect(await readFile(file, "utf8")).toBe(landofile);
    expect(await readFile(join(root, "fragment.yml"), "utf8")).toBe(fragment);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a cached remote include is read without leasing, changing cache timestamps, or reacquiring", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-remote-include-read-only-"));
  try {
    const cache = join(root, "cache");
    const commit = "a".repeat(40);
    const file = join(root, ".lando.yml");
    let acquisitions = 0;
    await writeFile(
      file,
      "name: inspection\nincludes:\n  - source: github:acme/inspection\n    path: fragment.yml\n",
    );
    const options = {
      ports: makeTestLandofilePorts(cache, cache, {
        git: {
          fetch: async ({ dest }) => {
            acquisitions++;
            await mkdir(dest, { recursive: true });
            await writeFile(join(dest, "fragment.yml"), "services:\n  remote:\n    image: alpine\n");
            return { commit };
          },
        },
      }),
      stateStore: makeTestLandofileStateStore(cache),
      templates: { modules: [] },
    };
    const observe = () => loadLandofileLayers(root, file, { ...options, readOnly: true });
    const cold = await Effect.runPromise(Effect.flip(observe()));
    expect(cold).toMatchObject({
      _tag: "LandofileIncludeError",
      remediation: expect.stringContaining("lando app:includes:update with network access"),
    });
    expect(cold.message).not.toContain("--no-network");
    expect(JSON.stringify(cold)).not.toContain("--no-network");
    await Effect.runPromise(loadLandofileLayers(root, file, options));
    const sources = join(cache, "sources");
    const entryDir = join(sources, "git", commit);
    const entry = join(entryDir, "entry.json");
    const leases = join(sources, ".leases");
    const lockfile = join(root, ".lando.lock.yml");
    await Promise.all([entry, leases, lockfile].map((path) => utimes(path, 1_000, 1_000)));
    const snapshot = async () =>
      Promise.all(
        (await readdir(root, { recursive: true })).sort().map(async (path) => {
          const absolute = join(root, path);
          const metadata = await stat(absolute);
          return [path, metadata.mtimeMs, metadata.isFile() ? await readFile(absolute, "utf8") : null];
        }),
      );
    const before = await snapshot();
    const result = await Effect.runPromise(observe());
    expect(result.document.services).toMatchObject({ remote: { image: "alpine" } });
    expect(await snapshot()).toEqual(before);

    await rm(entryDir, { recursive: true });
    const missing = await Effect.runPromise(Effect.result(observe()));
    expect(missing).toMatchObject({
      _tag: "Failure",
      failure: {
        _tag: "LandofileIncludeError",
        remediation: expect.stringContaining("lando app:includes:update with network access"),
      },
    });
    expect(JSON.stringify(missing)).not.toContain("--no-network");
    expect(acquisitions).toBe(1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
