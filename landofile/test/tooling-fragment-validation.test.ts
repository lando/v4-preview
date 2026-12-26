import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { IncludeEntry, type LandofileShape } from "@lando/sdk/schema";
import { Effect, Result, Schema } from "effect";

import { resolveAuthoredDocument as resolveLandofileIncludes } from "./include-pipeline.ts";
import { makeTestLandofilePorts, makeTestLandofileStateStore } from "./support.ts";

const failure = (landofile: LandofileShape, appRoot: string) =>
  Effect.runPromise(
    Effect.flip(
      resolveLandofileIncludes({
        landofile,
        appRoot,
        cacheRoot: join(appRoot, ".cache"),
        ports: makeTestLandofilePorts(join(appRoot, ".cache")),
        stateStore: makeTestLandofileStateStore(),
      }),
    ),
  );

describe("tooling fragment validation", () => {
  let appRoot: string;

  beforeEach(async () => {
    appRoot = await mkdtemp(join(tmpdir(), "lando-tooling-fragment-validation-"));
  });

  afterEach(async () => {
    await rm(appRoot, { recursive: true, force: true });
  });

  test("an invalid nested entry names the field it declares", async () => {
    // Given a fragment whose nested include authors the unsupported dir: field
    const file = join(appRoot, "parent.yml");
    await writeFile(
      file,
      "includes:\n  - source: ./tasks.yml\n    kind: tooling\n    namespace: api\n    dir: ./api\n",
    );

    // When the fragment is resolved
    const error = await failure(
      { includes: [{ kind: "tooling", namespace: "docs", source: "./parent.yml" }] },
      appRoot,
    );

    // Then the failure points at that field in the fragment
    expect(error).toMatchObject({
      _tag: "LandofileValidationError",
      file,
      issues: [{ path: ["includes", 0, "dir"], suggestion: expect.stringContaining('"dir"') }],
    });
  });

  test("an old toolingIncludes map in a fragment says to use includes", async () => {
    const file = join(appRoot, "parent.yml");
    await writeFile(file, "# team tasks\ntoolingIncludes:\n  api:\n    file: ./api.yml\n");
    const error = await failure(
      { includes: [{ kind: "tooling", namespace: "docs", source: "./parent.yml" }] },
      appRoot,
    );
    expect(error).toMatchObject({
      _tag: "LandofileValidationError",
      file,
      issues: [
        {
          path: ["toolingIncludes"],
          line: 2,
          source: { file, path: ["toolingIncludes"] },
          reason: "key.renamed",
          suggestion: expect.stringContaining("includes"),
        },
      ],
    });
  });

  test("a fragment key that is also a rejected Compose key still fails as an include error", async () => {
    // Given a tooling fragment declaring a services block carrying a rejected Compose key
    await writeFile(
      join(appRoot, "parent.yml"),
      ["services:", "  web:", "    container_name: pinned", ""].join("\n"),
      "utf8",
    );

    // When the fragment is resolved
    const error = await failure(
      { includes: [{ kind: "tooling", namespace: "docs", source: "./parent.yml" }] },
      appRoot,
    );

    // Then the fragment shape contract owns the failure instead of the Compose rejection surface
    expect(error._tag).toBe("LandofileIncludeError");
    if (error._tag === "LandofileIncludeError") expect(error.kind).toBe("forbidden-field");
  });

  test("a tooling fragment rejects top-level toolingDefaults", async () => {
    // Given
    await writeFile(
      join(appRoot, "parent.yml"),
      ["toolingDefaults:", "  service: appserver", "tooling:", "  build:", "    cmd: make", ""].join("\n"),
      "utf8",
    );

    // When
    const error = await failure(
      { includes: [{ kind: "tooling", namespace: "docs", source: "./parent.yml" }] },
      appRoot,
    );

    // Then
    expect(error._tag).toBe("LandofileIncludeError");
    if (error._tag === "LandofileIncludeError") {
      expect(error.kind).toBe("forbidden-field");
      expect(error.message).toContain('"toolingDefaults"');
    }
  });

  test.each([
    ["a bare path", "  - ./tasks.yml\n"],
    ["a Landofile entry", "  - source: ./tasks.yml\n    kind: landofile\n"],
    ["a Compose entry", "  - source: ./compose.yml\n    kind: compose\n"],
    ["an entry without a kind", "  - source: ./tasks.yml\n"],
  ])("a tooling fragment refuses %s and says what it allows", async (_case, entry) => {
    // Given a valid entry ahead of the refused one
    const file = join(appRoot, "parent.yml");
    await writeFile(join(appRoot, "ok.yml"), "tooling:\n  ok: echo ok\n");
    await writeFile(file, `includes:\n  - source: ./ok.yml\n    kind: tooling\n    namespace: ok\n${entry}`);

    // When the fragment is resolved
    const error = await failure(
      { includes: [{ kind: "tooling", namespace: "docs", source: "./parent.yml" }] },
      appRoot,
    );

    // Then the failure points at the entry in the fragment
    expect(error).toMatchObject({
      _tag: "LandofileIncludeError",
      kind: "forbidden-field",
      file,
      path: ["includes", 1],
      remediation: expect.stringContaining("kind: tooling"),
    });
  });

  test.each([
    ["path", { path: "tasks.yml" }],
    ["version", { version: "main" }],
  ] as const)("a canonical tooling include rejects the %s transport field", async (_field, transport) => {
    // Given a local tooling include carrying a transport-only field
    const landofile: LandofileShape = {
      includes: [
        {
          source: "./tasks.yml",
          kind: "tooling",
          namespace: "docs",
          ...transport,
        },
      ],
    };

    // When the include is resolved
    const error = await failure(landofile, appRoot);

    // Then the ignored field fails closed before the source is loaded
    expect(error._tag).toBe("LandofileIncludeError");
    if (error._tag === "LandofileIncludeError") expect(error.kind).toBe("forbidden-field");
  });

  test("a canonical tooling include rejects checksum at schema validation", () => {
    // Given
    const entry = { source: "./tasks.yml", kind: "tooling", namespace: "docs", checksum: "sha256:ignored" };
    // When
    const result = Schema.decodeUnknownResult(IncludeEntry)(entry, { onExcessProperty: "error" });
    // Then
    expect(Result.isFailure(result)).toBe(true);
  });

  test.each(["https://example.com/tasks.yml", "deploy@git.example.test:team/r.git#tasks.yml"])(
    "a canonical tooling include rejects remote source %s",
    async (source) => {
      // Given a tooling include with a remote source
      const landofile: LandofileShape = {
        includes: [{ source, kind: "tooling", namespace: "docs" }],
      };

      // When the include is resolved
      const error = await failure(landofile, appRoot);

      // Then the local-file-only contract fails closed without network access
      expect(error._tag).toBe("LandofileIncludeError");
      if (error._tag === "LandofileIncludeError") expect(error.kind).toBe("forbidden-field");
    },
  );

  test("a tooling fragment rejects a non-list includes value", async () => {
    // Given
    await writeFile(join(appRoot, "parent.yml"), "includes: false\n", "utf8");

    // When the fragment is resolved
    const error = await failure(
      { includes: [{ kind: "tooling", namespace: "docs", source: "./parent.yml" }] },
      appRoot,
    );

    // Then the malformed collection fails instead of disappearing
    expect(error).toMatchObject({
      _tag: "LandofileValidationError",
      file: join(appRoot, "parent.yml"),
      issues: expect.arrayContaining([expect.objectContaining({ path: ["includes"] })]),
    });
  });
});
