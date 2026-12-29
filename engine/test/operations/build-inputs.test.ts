import { expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AbsolutePath } from "@lando/sdk/schema";
import { Effect } from "effect";
import { appConfigLint } from "../../src/operations/app-config-lint.ts";
import * as Registry from "../../src/plugins/registry.ts";
import * as FileSystem from "../../src/services/file-system.ts";
import { appWith, makeWorld, service, web } from "./preview-world-support.ts";

test("rebuild refuses a missing build folder without stopping an already running service", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "lando-build-input-rebuild-"));
  try {
    const context = AbsolutePath.make(join(cwd, "missing"));
    const planned = appWith([service("web", { artifact: { kind: "build", context } })]);
    const world = makeWorld(planned, { applied: appWith([web]), seeds: [{ service: web }], builds: true });
    const result = await world.attempt({ operation: "rebuild" });
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: {
        _tag: "LandofileValidationError",
        issues: [{ reason: "build.context-missing", message: expect.stringContaining(context) }],
      },
    });
    expect([...world.engine.containers.entries.values()].map(({ status }) => status)).toEqual(["running"]);
    expect(world.engine.httpRequests.filter(({ method }) => method !== "GET")).toEqual([]);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("lint locates one build input error per service alongside unrelated findings", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "lando-build-inputs-"));
  const file = join(cwd, ".lando.yml");
  try {
    await writeFile(
      file,
      `name: build-inputs
services:
  missing:
    type: compose
    build: ./missing
  not-folder:
    type: compose
    build:
      context: ./file
      dockerfile: never-read
  no-dockerfile:
    type: compose
    build: { context: ./valid, dockerfile: nope }
  no-default-dockerfile:
    type: compose
    build: ./valid
  lowercase-dockerfile:
    type: compose
    build: ./lowercase
  bad-ignore:
    type: compose
    build: { context: ./ignored, dockerfile_inline: "FROM alpine:3" }
  bad-env:
    type: compose
    image: alpine:3
    env_file: ./bad.env
`,
    );
    await writeFile(join(cwd, "file"), "");
    await mkdir(join(cwd, "valid"));
    await mkdir(join(cwd, "lowercase"));
    await writeFile(join(cwd, "lowercase", "dockerfile"), "FROM alpine:3\n");
    await mkdir(join(cwd, "ignored", ".dockerignore"), { recursive: true });
    const result = await Effect.runPromise(
      appConfigLint({ cwd }).pipe(Effect.provide([Registry.layer, FileSystem.layer])),
    );
    expect(result.valid).toBe(false);
    const expected = [
      { sourcePath: ["services", "missing", "build"], line: 5, input: "missing" },
      { sourcePath: ["services", "not-folder", "build", "context"], line: 9, input: "file" },
      { sourcePath: ["services", "no-dockerfile", "build", "dockerfile"], line: 13, input: "valid/nope" },
      { sourcePath: ["services", "no-default-dockerfile", "build"], line: 16, input: "valid/Dockerfile" },
      {
        sourcePath: ["services", "bad-ignore", "build", "context"],
        line: 22,
        input: "ignored/.dockerignore",
      },
      { sourcePath: ["services", "bad-env", "env_file"], line: 26, input: "bad.env" },
    ];
    expect(result.violations).toHaveLength(expected.length);
    for (const { sourcePath, line, input } of expected) {
      expect(result.violations).toContainEqual(
        expect.objectContaining({
          severity: "error",
          line,
          source: expect.objectContaining({ file, path: sourcePath }),
          message: expect.stringContaining(join(cwd, input)),
        }),
      );
    }
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

// Other systems can't hold both names.
test.skipIf(process.platform !== "linux")(
  "a folder named dockerfile doesn't hide the Dockerfile",
  async () => {
    const cwd = await mkdtemp(join(tmpdir(), "lando-build-dockerfile-folder-"));
    try {
      await mkdir(join(cwd, "dockerfile"));
      await writeFile(join(cwd, "Dockerfile"), "FROM alpine:3\n");
      await writeFile(
        join(cwd, ".lando.yml"),
        "name: build-inputs\nservices:\n  web:\n    type: compose\n    build: .\n",
      );
      const result = await Effect.runPromise(
        appConfigLint({ cwd }).pipe(Effect.provide([Registry.layer, FileSystem.layer])),
      );
      expect(result.violations).toEqual([]);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  },
);

test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "lint explains when Lando cannot read the build folder",
  async () => {
    const cwd = await mkdtemp(join(tmpdir(), "lando-build-folder-permissions-"));
    const folder = join(cwd, "unreadable");
    try {
      await mkdir(folder, { mode: 0o000 });
      await writeFile(
        join(cwd, ".lando.yml"),
        "name: build-inputs\nservices:\n  web:\n    type: compose\n    build: ./unreadable\n",
      );
      const result = await Effect.runPromise(
        appConfigLint({ cwd }).pipe(Effect.provide([Registry.layer, FileSystem.layer])),
      );
      expect(result.violations).toEqual([
        expect.objectContaining({
          severity: "error",
          line: 5,
          message: expect.stringContaining(folder),
          suggestion: expect.stringContaining("permissions"),
        }),
      ]);
    } finally {
      await chmod(folder, 0o700).catch(() => undefined);
      await rm(cwd, { recursive: true, force: true });
    }
  },
);
