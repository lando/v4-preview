import { constants } from "node:fs";
import { mkdtemp, open, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, extname, join, relative } from "node:path";
import { canonicalJson, sha256Hex } from "@lando/sdk/digest";
import type { HostApprovalRequiredError } from "@lando/sdk/errors";
import type { ProcessRunner } from "@lando/sdk/services";
import { Context, Effect } from "effect";
import { discoveryFailure } from "./author-closure-error.ts";
import { authorVersion } from "./author-closure-observations.ts";
import { type AuthorClosure, DiscoveryRefusal, checkAuthorLimit } from "./author-closure-protocol.ts";
import { discoverAuthorClosure, verifyAuthorClosure } from "./author-dependency-closure.ts";
import { isAuthorImportTerminal } from "./author-imports.ts";
import { hostModules } from "./host-module-table.ts";
import type { LandofileSourceDigest } from "./source-file.ts";

const snapshotModules = new Set(Object.keys(hostModules));

interface SelectedTypeScriptSource {
  readonly filePath: string;
  readonly digest: LandofileSourceDigest;
  readonly expectedApprovalDigest?: string;
}

type AuthorizeSelectedTypeScript = (
  appRoot: string,
  source: SelectedTypeScriptSource,
) => Effect.Effect<string, HostApprovalRequiredError>;

/** Invocation-owned project approval, independent of plugin and recipe module loading. */
export const AuthorizeProjectTypeScript = Context.Reference<AuthorizeSelectedTypeScript | undefined>(
  "@lando/landofile/AuthorizeProjectTypeScript",
  { defaultValue: () => undefined },
);

const readCoveredFiles = (closure: AuthorClosure) =>
  Effect.tryPromise({
    try: async () => {
      const files = new Map<string, Buffer>();
      let size = 0;
      for (const { path, physical, kind, version } of closure.observations) {
        if (kind !== "file" || files.has(physical)) continue;
        const file = await open(
          physical,
          constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0),
        );
        try {
          const before = await file.stat({ bigint: true });
          if (authorVersion(before) !== version) throw new DiscoveryRefusal({ reason: "changed", path });
          const length = Number(before.size);
          size += length;
          checkAuthorLimit("bytes per input", length, { path });
          checkAuthorLimit("bytes read", size, { path });
          const bytes = Buffer.alloc(length);
          let offset = 0;
          while (offset < length) {
            const { bytesRead } = await file.read(bytes, offset, length - offset, offset);
            if (bytesRead === 0) break;
            offset += bytesRead;
          }
          if (offset !== length || authorVersion(await file.stat({ bigint: true })) !== version) {
            throw new DiscoveryRefusal({ reason: "changed", path });
          }
          files.set(physical, bytes);
        } finally {
          await file.close();
        }
      }
      return files;
    },
    catch: discoveryFailure,
  });

const bundleReviewedSource = (
  root: string,
  entry: string,
  closure: AuthorClosure,
  files: ReadonlyMap<string, Buffer>,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const compilerRoot = yield* Effect.acquireRelease(
        Effect.tryPromise({
          try: () => mkdtemp(join(tmpdir(), "lando-snapshot-compiler-")),
          catch: discoveryFailure,
        }),
        (directory) =>
          Effect.promise(() => rm(directory, { recursive: true, force: true }).catch(() => undefined)),
      );
      return yield* Effect.tryPromise({
        try: async () => {
          const tsconfig = join(compilerRoot, "tsconfig.json");
          await Bun.write(tsconfig, "{}");
          const physical = new Map(closure.observations.map(({ path, physical }) => [path, physical]));
          const targets = new Map(
            closure.edges.map(({ importer, mode, specifier, target }) => [
              JSON.stringify([physical.get(importer) ?? importer, mode, specifier]),
              physical.get(target) ?? target,
            ]),
          );
          const result = await Bun.build({
            root,
            entrypoints: [entry],
            format: "esm",
            target: "bun",
            env: "disable",
            tsconfig,
            plugins: [
              {
                name: "lando-reviewed-project-modules",
                setup(build) {
                  build.onResolve({ filter: /.*/u }, ({ importer, kind, path }) => {
                    if (importer === "" && path === entry) return { path: entry, namespace: "reviewed" };
                    if (isAuthorImportTerminal(path, snapshotModules)) return { path, external: true };
                    const mode = kind === "require-call" || kind === "require-resolve" ? "require" : "import";
                    const target = targets.get(JSON.stringify([importer, mode, path]));
                    if (target === undefined || !files.has(target))
                      throw new Error("The requested module is outside the reviewed graph");
                    return { path: target, namespace: "reviewed" };
                  });
                  build.onLoad({ filter: /.*/u, namespace: "reviewed" }, ({ path }) => {
                    const contents = files.get(path)?.toString("utf8");
                    const ext = extname(path);
                    const loader =
                      ext === ".json" || ext === ".jsx" || ext === ".tsx"
                        ? ext.slice(1)
                        : /\.[cm]?ts$/u.test(ext)
                          ? "ts"
                          : /\.[cm]?js$/u.test(ext)
                            ? "js"
                            : undefined;
                    if (contents === undefined || loader === undefined || /\bmacro\b/u.test(contents))
                      throw new Error("The reviewed module cannot be loaded from an in-memory snapshot");
                    if (loader !== "json" && /\bimport\s*\.\s*meta\b/u.test(contents)) {
                      if (loader !== "js" && loader !== "ts")
                        throw new Error("The reviewed module uses unsupported module metadata");
                      // The snapshot is bundled at a synthetic location. Static directory metadata
                      // must refer to the verified module on disk, including in a managed copy.
                      const projected = new Bun.Transpiler({
                        loader,
                        define: { "import.meta.dir": JSON.stringify(dirname(path)) },
                      }).transformSync(contents);
                      if (/\bimport\s*\.\s*meta\b/u.test(projected))
                        throw new Error("The reviewed module uses unsupported module metadata");
                      return { contents: projected, loader: "js" };
                    }
                    return { contents, loader: loader as "json" | "jsx" | "tsx" | "ts" | "js" };
                  });
                },
              },
            ],
          });
          const [output, ...others] = result.outputs;
          if (!result.success || output === undefined || others.length !== 0)
            throw new Error("Invalid snapshot build");
          const content = await output.text();
          const imports = new Bun.Transpiler({ loader: "js" }).scanImports(content);
          if (
            /\b(?:import|require)\s*(?:\/\*|\/\/|\()|\bimport\s*\.\s*meta\b/u.test(content) ||
            imports.some(
              ({ path, kind }) => kind === "require-call" || !isAuthorImportTerminal(path, snapshotModules),
            )
          )
            throw new Error("The snapshot still requires unverified module resolution");
          return content;
        },
        catch: () =>
          discoveryFailure(
            new DiscoveryRefusal({
              reason: "unsupported",
              path: entry,
              rule: "module graph cannot be evaluated from the reviewed snapshot",
            }),
          ),
      });
    }),
  );

/** Collect literal source and resolution inputs without invoking the author module loader. */
export const prepareTypeScriptApprovalContent = Effect.fnUntraced(function* (
  appRoot: string,
  selected: readonly SelectedTypeScriptSource[],
  runner: typeof ProcessRunner.Service,
) {
  const canonicalRoot = yield* Effect.tryPromise({ try: () => realpath(appRoot), catch: discoveryFailure });
  const closure = yield* discoverAuthorClosure(
    {
      appRoot,
      tsLayers: selected.map(({ filePath }) => filePath),
      explicitExcludes: [],
      omittedLayers: [],
      scanOnly: true,
    },
    runner,
  );
  const files = yield* readCoveredFiles(closure);
  const hashes = Object.fromEntries([...files].map(([path, bytes]) => [path, sha256Hex(bytes)]));
  yield* verifyAuthorClosure(closure);
  const sources = yield* Effect.forEach(selected, ({ filePath, digest }) =>
    Effect.tryPromise({
      try: async () => {
        const physical = await realpath(filePath);
        if (hashes[physical] !== digest) throw new DiscoveryRefusal({ reason: "changed", path: filePath });
        return physical;
      },
      catch: discoveryFailure,
    }),
  );
  const digest = sha256Hex(
    canonicalJson(["lando-typescript-approval", 3, sources, hashes, closure.edges, closure.links]),
  );
  // Compare exact file bytes and resolved graph in the copy layout. The durable digest also
  // binds absolute paths and source links, which can become physical files in a full fork.
  const forkContentAt = (
    coordinate = (path: string) => relative(canonicalRoot, path).replaceAll("\\", "/"),
  ) =>
    sha256Hex(
      canonicalJson([
        sources.map(coordinate),
        Object.entries(hashes)
          .map(([path, hash]) => canonicalJson([coordinate(path), hash]))
          .sort(),
        closure.edges
          .map(({ importer, target, mode, specifier }) =>
            canonicalJson([coordinate(importer), coordinate(target), mode, specifier]),
          )
          .sort(),
      ]),
    );
  const verifyUnchanged = Effect.gen(function* () {
    yield* Effect.tryPromise({
      try: async () => {
        if ((await realpath(appRoot)) !== canonicalRoot) {
          throw new DiscoveryRefusal({ reason: "changed", path: appRoot });
        }
        for (const [index, { filePath }] of selected.entries()) {
          if ((await realpath(filePath)) !== sources[index]) {
            throw new DiscoveryRefusal({ reason: "changed", path: filePath });
          }
        }
      },
      catch: discoveryFailure,
    });
    yield* verifyAuthorClosure(closure);
  });
  const [entry, ...remaining] = sources;
  if (entry === undefined || remaining.length !== 0)
    return yield* discoveryFailure(new DiscoveryRefusal({ reason: "unsupported", path: appRoot }));
  const snapshot = bundleReviewedSource(canonicalRoot, entry, closure, files).pipe(
    Effect.tap(() => verifyUnchanged),
  );
  return { canonicalRoot, digest, forkContentAt, verifyUnchanged, snapshot };
});
