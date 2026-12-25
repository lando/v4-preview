import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { FileSystem, type ServiceType } from "@lando/sdk/services";
import { Effect, Result, Schema } from "effect";

import { loadAuthorizedServiceProjectFiles } from "../../src/planner/node-authoring.ts";
import { loadServiceTypeProjectFiles } from "../../src/planner/project-files.ts";
import * as BunFileSystem from "../../src/services/file-system.ts";

// Backslashes are separators only on Windows for this native-path loader.
const separators = sep === "\\" ? ["/", "\\"] : ["/"];

test("a non-Node service with a custom image still receives declared project files", async () => {
  const appRoot = await mkdtemp(join(tmpdir(), "lando-project-custom-image-"));
  try {
    const service = { type: "example", image: "example:custom" };
    const serviceType: ServiceType = {
      id: "example",
      name: "Example",
      base: "lando",
      schema: Schema.Unknown,
      projectFiles: () => [{ path: "example.toml", maxBytes: 64 }],
      resolve: () => Effect.die("Not used during project-file acquisition"),
    };
    await writeFile(join(appRoot, "example.toml"), "enabled = true\n");

    const files = await Effect.runPromise(
      Effect.gen(function* () {
        return yield* loadAuthorizedServiceProjectFiles({
          appRoot,
          name: "web",
          service,
          serviceType,
          pinnedService: service,
          resolvedArtifactTag: undefined,
          fileSystem: yield* FileSystem,
        });
      }).pipe(Effect.provide(BunFileSystem.layer)),
    );

    expect(files).toMatchObject([{ path: "example.toml", present: true, text: "enabled = true\n" }]);
  } finally {
    await rm(appRoot, { recursive: true, force: true });
  }
});

for (const separator of separators) {
  test.each(["packageRoot", "candidate"] as const)(
    `rejects %s traversal outside the app root with ${JSON.stringify(separator)} separators`,
    async (target) => {
      // Given a readable outside candidate, not merely a nonexistent path.
      const directory = await mkdtemp(join(tmpdir(), "lando-project-traversal-"));
      const appRoot = join(directory, "app");
      try {
        await mkdir(appRoot);
        await writeFile(join(directory, ".nvmrc"), "22.11.0\n");
        const outside = ["..", ".nvmrc"].join(separator);
        // When either the package root or the declaration escapes.
        const result = await Effect.runPromise(
          Effect.gen(function* () {
            const fileSystem = yield* FileSystem;
            return yield* Effect.result(
              loadServiceTypeProjectFiles({
                appRoot,
                serviceName: "web",
                packageRoot: target === "packageRoot" ? `..${separator}` : ".",
                declarations: [{ path: outside, maxBytes: 64 }],
                fileSystem,
              }),
            );
          }).pipe(Effect.provide(BunFileSystem.layer)),
        );
        // Then containment fails in the typed error channel.
        expect(Result.isFailure(result)).toBe(true);
        if (Result.isFailure(result)) {
          expect(result.failure._tag).toBe("LandofileValidationError");
          expect(result.failure.issues[0]?.message).toContain("escapes the app root");
        }
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    },
  );

  test.each(["package ancestor", "package directory", "candidate ancestor", "candidate leaf"])(
    `rejects a symlinked %s with ${JSON.stringify(separator)} separators`,
    async (target) => {
      // Given a static symlink to a real, readable outside candidate.
      const directory = await mkdtemp(join(tmpdir(), "lando-project-symlink-"));
      const appRoot = join(directory, "app");
      const outside = join(directory, "outside");
      try {
        await mkdir(appRoot);
        await mkdir(join(outside, "nested"), { recursive: true });
        await writeFile(join(outside, ".nvmrc"), "22.11.0\n");
        await writeFile(join(outside, "nested", ".nvmrc"), "22.11.0\n");
        const leaf = target === "candidate leaf";
        await symlink(
          leaf ? join(outside, ".nvmrc") : outside,
          join(appRoot, "linked"),
          leaf ? "file" : "junction",
        );
        const packageRoot =
          target === "package ancestor"
            ? ["linked", "nested"].join(separator)
            : target === "package directory"
              ? "linked"
              : ".";
        const candidate = leaf ? "linked" : ["linked", "nested", ".nvmrc"].join(separator);
        // When the loader inspects the package or candidate path.
        const result = await Effect.runPromise(
          Effect.gen(function* () {
            const fileSystem = yield* FileSystem;
            return yield* Effect.result(
              loadServiceTypeProjectFiles({
                appRoot,
                serviceName: "web",
                packageRoot,
                declarations: [{ path: candidate, maxBytes: 64 }],
                fileSystem,
              }),
            );
          }).pipe(Effect.provide(BunFileSystem.layer)),
        );
        // Then no inference input is returned through the symlink.
        expect(Result.isFailure(result)).toBe(true);
        if (Result.isFailure(result)) {
          expect(result.failure._tag).toBe("LandofileValidationError");
          expect(result.failure.issues[0]?.message).toContain("is a symbolic link");
        }
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    },
  );
}

test.each([
  { name: "oversize candidate", packageRoot: ".", maxBytes: 4, available: true, message: "read limit" },
  {
    name: "missing packageRoot directory",
    packageRoot: "missing",
    maxBytes: 64,
    available: true,
    message: "directory does not exist",
  },
  {
    name: "absent FileSystem service",
    packageRoot: ".",
    maxBytes: 64,
    available: false,
    message: "FileSystem service is unavailable",
  },
])("rejects $name as a typed failure", async ({ packageRoot, maxBytes, available, message }) => {
  // Given a real candidate and the requested invalid loading condition.
  const appRoot = await mkdtemp(join(tmpdir(), "lando-project-negative-"));
  try {
    await writeFile(join(appRoot, ".nvmrc"), "22.11.0\n");
    // When loading declared inference inputs.
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const fileSystem = available ? yield* FileSystem : undefined;
        return yield* Effect.result(
          loadServiceTypeProjectFiles({
            appRoot,
            serviceName: "web",
            packageRoot,
            declarations: [{ path: ".nvmrc", maxBytes }],
            fileSystem,
          }),
        );
      }).pipe(Effect.provide(BunFileSystem.layer)),
    );
    // Then the condition is rejected without an Effect defect or inferred data.
    expect(Result.isFailure(result)).toBe(true);
    if (Result.isFailure(result)) {
      expect(result.failure._tag).toBe("LandofileValidationError");
      expect(result.failure.issues[0]?.message).toContain(message);
    }
  } finally {
    await rm(appRoot, { recursive: true, force: true });
  }
});

test.each([
  { name: "an oversized candidate", setup: "oversize" },
  { name: "a candidate that is a directory", setup: "directory" },
] as const)("attributes $name to the project file, not packageRoot", async ({ setup }) => {
  const appRoot = await mkdtemp(join(tmpdir(), "lando-project-attribution-"));
  try {
    if (setup === "oversize") await writeFile(join(appRoot, ".nvmrc"), "22.11.0\n");
    else await mkdir(join(appRoot, ".nvmrc"));
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem;
        return yield* Effect.result(
          loadServiceTypeProjectFiles({
            appRoot,
            serviceName: "web",
            packageRoot: ".",
            declarations: [{ path: ".nvmrc", maxBytes: 4 }],
            fileSystem,
          }),
        );
      }).pipe(Effect.provide(BunFileSystem.layer)),
    );
    expect(Result.isFailure(result)).toBe(true);
    if (Result.isFailure(result)) {
      const file = join(appRoot, ".nvmrc");
      expect(result.failure.file).toBe(file);
      expect(result.failure.issues).toMatchObject([
        { path: ["services", "web"], source: { layer: "project-file", file, path: [] } },
      ]);
    }
  } finally {
    await rm(appRoot, { recursive: true, force: true });
  }
});

test("reports project traversal as a typed failure rather than an Effect defect", async () => {
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem;
      return yield* Effect.result(
        loadServiceTypeProjectFiles({
          appRoot: "/app",
          serviceName: "web",
          packageRoot: "../outside",
          declarations: [{ path: "../outside/.nvmrc", maxBytes: 1_048_576 }],
          fileSystem,
        }),
      );
    }).pipe(Effect.provide(BunFileSystem.layer)),
  );

  expect(Result.isFailure(result)).toBe(true);
  if (Result.isFailure(result)) expect(result.failure._tag).toBe("LandofileValidationError");
});

test("fingerprints original file bytes including a UTF-8 BOM", async () => {
  const appRoot = await mkdtemp(join(tmpdir(), "lando-project-file-bytes-"));
  const bytes = new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode("22.11.0\n")]);
  try {
    await writeFile(join(appRoot, ".nvmrc"), bytes);
    const files = await Effect.runPromise(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem;
        return yield* loadServiceTypeProjectFiles({
          appRoot,
          serviceName: "web",
          packageRoot: ".",
          declarations: [{ path: ".nvmrc", maxBytes: 1_048_576 }],
          fileSystem,
        });
      }).pipe(Effect.provide(BunFileSystem.layer)),
    );

    expect(files[0]).toMatchObject({
      present: true,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    });
  } finally {
    await rm(appRoot, { recursive: true, force: true });
  }
});

test("reads each canonical candidate path once and keeps declaration order", async () => {
  const appRoot = await mkdtemp(join(tmpdir(), "lando-project-dedupe-"));
  try {
    await writeFile(join(appRoot, "package.json"), JSON.stringify({ packageManager: "pnpm@9.15.0" }));
    const files = await Effect.runPromise(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem;
        return yield* loadServiceTypeProjectFiles({
          appRoot,
          serviceName: "web",
          packageRoot: ".",
          declarations: [
            { path: "./package.json", maxBytes: 1_048_576 },
            { path: "package.json", maxBytes: 1_048_576 },
            { path: ".nvmrc", maxBytes: 1_048_576 },
          ],
          fileSystem,
        });
      }).pipe(Effect.provide(BunFileSystem.layer)),
    );

    expect(files.map((file) => file.path)).toEqual(["package.json", ".nvmrc"]);
    expect(files[0]).toMatchObject({ present: true, sha256: expect.any(String) });
  } finally {
    await rm(appRoot, { recursive: true, force: true });
  }
});

test("attributes a symlinked candidate to the contained path, never the link target", async () => {
  const directory = await mkdtemp(join(tmpdir(), "lando-project-candidate-link-"));
  const appRoot = join(directory, "app");
  try {
    await mkdir(appRoot);
    await writeFile(join(directory, "real-package.json"), JSON.stringify({ packageManager: "pnpm@9.15.0" }));
    await symlink(join(directory, "real-package.json"), join(appRoot, "package.json"));
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem;
        return yield* Effect.result(
          loadServiceTypeProjectFiles({
            appRoot,
            serviceName: "web",
            packageRoot: ".",
            declarations: [{ path: "package.json", maxBytes: 1_048_576 }],
            fileSystem,
          }),
        );
      }).pipe(Effect.provide(BunFileSystem.layer)),
    );

    expect(Result.isFailure(result)).toBe(true);
    if (Result.isFailure(result)) {
      const file = join(appRoot, "package.json");
      expect(result.failure.file).toBe(file);
      expect(result.failure.issues).toMatchObject([
        { path: ["services", "web"], source: { layer: "project-file", file, path: [] } },
      ]);
      expect(result.failure.issues[0]?.message).toContain("package.json is a symbolic link");
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
