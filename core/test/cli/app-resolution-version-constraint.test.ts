import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertLandoVersionConstraint, loadUserLandofile } from "@lando/engine/landofile/app-resolution";
import { resolveLandofileIncludes } from "@lando/engine/services/landofile-live";
import { makeTestStateStore } from "@lando/engine/testing/state-store";
import { buildLandofileLoadScope } from "@lando/landofile/pipeline/materialize";
import { provenanceOf } from "@lando/landofile/provenance";
import { landofileSourceDigest } from "@lando/landofile/source-file";
import { AuthorizeProjectTypeScript } from "@lando/landofile/typescript-approval-content";
import { createBufferedRendererIO } from "@lando/renderer/io";
import { LandofileShape } from "@lando/sdk/schema";
import { LandofileService } from "@lando/sdk/services";
import { type Context, Effect, Layer, Schema } from "effect";
import { runWithRendererHandling } from "../../src/cli/renderer-boundary.ts";
import * as TestLandofileServiceLayer from "../_support/landofile-layer.ts";

const landofile = (lando?: string): LandofileShape => (lando === undefined ? {} : { lando });

const fakeLandofileService = (shape: LandofileShape): Context.Service.Shape<typeof LandofileService> => ({
  discover: Effect.succeed(literalLandofile(shape, process.cwd())),
});

describe("assertLandoVersionConstraint", () => {
  test("passes when the running version satisfies the constraint", async () => {
    await Effect.runPromise(
      assertLandoVersionConstraint(landofile("<5"), undefined, { runningVersion: "4.2.0" }),
    );
  });

  test("passes when no lando constraint is declared", async () => {
    await Effect.runPromise(
      assertLandoVersionConstraint(landofile(), undefined, { runningVersion: "4.2.0" }),
    );
  });

  test("passes a prerelease within the numeric range", async () => {
    await Effect.runPromise(
      assertLandoVersionConstraint(landofile(">=4.1 <5"), undefined, { runningVersion: "4.1.0-beta.2" }),
    );
  });

  test("fails closed with LandofileVersionConstraintError when unsatisfied", async () => {
    const error = await Effect.runPromise(
      Effect.flip(assertLandoVersionConstraint(landofile(">=4.1"), undefined, { runningVersion: "4.0.0" })),
    );

    expect(error._tag).toBe("LandofileVersionConstraintError");
    if (error._tag !== "LandofileVersionConstraintError") throw new Error("wrong error tag");
    expect(error.runningVersion).toBe("4.0.0");
    expect(error.constraints).toEqual([
      { range: ">=4.1", source: ".lando.yml", layer: "canonical", order: 3 },
    ]);
    expect(error.remediation).toContain("lando update");
    expect(error.message).toContain(">=4.1");
    expect(error.message).toContain("canonical layer, order 3");
  });

  test("rejects an unparseable range with LandofileParseError", async () => {
    const error = await Effect.runPromise(
      Effect.flip(
        assertLandoVersionConstraint(landofile("not-a-range"), undefined, { runningVersion: "4.2.0" }),
      ),
    );

    expect(error._tag).toBe("LandofileParseError");
    expect(error.message.toLowerCase()).toContain("semver range");
  });

  test("LANDO_SKIP_VERSION_CONSTRAINT=1 downgrades the failure to one warning notice", async () => {
    const io = createBufferedRendererIO();

    await runWithRendererHandling(
      assertLandoVersionConstraint(landofile(">=4.1"), undefined, {
        runningVersion: "4.0.0",
        env: { LANDO_SKIP_VERSION_CONSTRAINT: "1" },
      }).pipe(Effect.as({ checked: true })),
      {
        runtime: Layer.empty,
        rendererMode: "plain",
        resultFormat: "text",
        command: "test:version-constraint",
        resultSchema: Schema.Struct({ checked: Schema.Boolean }),
        io,
        render: () => "",
        formatError: ({ error }) => String(error),
      },
    );

    // One notice, naming the unsatisfied range, the file that set it, and what to do about it.
    expect(io.stderr().split("⚠")).toHaveLength(2);
    expect(io.stderr()).toContain(">=4.1");
    expect(io.stderr()).toContain("from .lando.yml");
    expect(io.stderr()).toContain("lando update");
  });

  test("skipping a constraint succeeds without an event service", async () => {
    await Effect.runPromise(
      assertLandoVersionConstraint(landofile(">=4.1"), undefined, {
        runningVersion: "4.0.0",
        env: { LANDO_SKIP_VERSION_CONSTRAINT: "1" },
      }),
    );
  });

  test("skip records structured warnings in the machine result envelope", async () => {
    const io = createBufferedRendererIO();

    await runWithRendererHandling(
      assertLandoVersionConstraint(landofile(">=5"), undefined, {
        runningVersion: "4.2.0",
        env: { LANDO_SKIP_VERSION_CONSTRAINT: "1" },
      }).pipe(Effect.as({ checked: true })),
      {
        runtime: Layer.empty,
        rendererMode: "lando",
        resultFormat: "json",
        command: "test:version-constraint",
        resultSchema: Schema.Struct({ checked: Schema.Boolean }),
        io,
        render: () => "",
        formatError: ({ error }) => String(error),
      },
    );

    expect(JSON.parse(io.stdoutLines()[0] ?? "{}")).toMatchObject({
      warnings: [
        {
          code: "LANDO_VERSION_CONSTRAINT_SKIPPED",
          context: {
            range: ">=5",
            source: ".lando.yml",
            layer: "canonical",
            order: "3",
            runningVersion: "4.2.0",
          },
        },
      ],
    });
    expect(io.stderr()).toBe("");
  });
});

describe("lando: is a distinct surface from runtime: and api:", () => {
  test("runtime: and service api: alone never trigger the version-constraint check", async () => {
    const shape = Schema.decodeUnknownSync(LandofileShape)({
      runtime: 4,
      services: { web: { api: 4, type: "lando" } },
    });
    await Effect.runPromise(assertLandoVersionConstraint(shape, undefined, { runningVersion: "0.0.1" }));
  });

  test("only lando: drives the constraint while runtime:/api: coexist untouched", async () => {
    const shape = Schema.decodeUnknownSync(LandofileShape)({
      runtime: 4,
      lando: ">=99",
      services: { web: { api: 4, type: "lando" } },
    });
    const error = await Effect.runPromise(
      Effect.flip(assertLandoVersionConstraint(shape, undefined, { runningVersion: "4.0.0" })),
    );

    expect(error._tag).toBe("LandofileVersionConstraintError");
  });
});

describe("loadUserLandofile version-constraint enforcement", () => {
  test("rejects a Landofile whose constraint the running core version fails", async () => {
    const error = await Effect.runPromise(
      Effect.flip(loadUserLandofile(fakeLandofileService(landofile(">=4.1")))),
    );

    expect(error._tag).toBe("LandofileVersionConstraintError");
  });

  test("returns the Landofile when the constraint is satisfied", async () => {
    const result = await Effect.runPromise(loadUserLandofile(fakeLandofileService(landofile(">=0.0.0"))));

    expect(result.document.lando).toBe(">=0.0.0");
  });

  test("enforces included lando constraints even when the root layer is looser", async () => {
    const appRoot = await mkdtemp(join(tmpdir(), "lando-version-constraint-app-"));
    try {
      const rootPath = join(appRoot, ".lando.yml");
      const fragmentPath = join(appRoot, "fragment.yml");
      await writeFile(fragmentPath, "lando: '>=4.5'\n", "utf8");

      const authored = { lando: ">=4.1", includes: ["fragment.yml"] };
      const loadScope = await Effect.runPromise(
        buildLandofileLoadScope([{ file: rootPath, value: authored }]),
      );
      const resolved = await Effect.runPromise(
        resolveLandofileIncludes({
          landofile: authored,
          loadScope,
          appRoot,
          sourcePath: rootPath,
        }).pipe(Effect.provide(makeTestStateStore().layer)),
      );
      const error = await Effect.runPromise(
        Effect.flip(
          assertLandoVersionConstraint(resolved, provenanceOf(resolved), { runningVersion: "4.2.0" }),
        ),
      );

      expect(resolved.document.lando).toBe(">=4.1");
      expect(error._tag).toBe("LandofileVersionConstraintError");
      if (error._tag !== "LandofileVersionConstraintError") throw new Error("wrong error tag");
      expect(error.constraints).toEqual([
        { range: ">=4.5", source: fragmentPath, layer: "canonical", order: 3 },
      ]);
    } finally {
      await rm(appRoot, { recursive: true, force: true });
    }
  });

  test("uses the discovered .lando.ts source path for direct constraints", async () => {
    const appRoot = await mkdtemp(join(tmpdir(), "lando-version-constraint-ts-app-"));
    const previousCwd = process.cwd();
    try {
      const filePath = join(appRoot, ".lando.ts");
      const source = 'export default { name: "ts-app", lando: ">=99" };\n';
      await writeFile(filePath, source, "utf8");
      process.chdir(appRoot);

      const read = Effect.flatMap(LandofileService, (service) =>
        Effect.flip(loadUserLandofile(service)),
      ).pipe(Effect.provide(TestLandofileServiceLayer.layer));
      expect((await Effect.runPromise(read))._tag).toBe("HostApprovalRequiredError");
      const error = await Effect.runPromise(
        read.pipe(
          Effect.provideService(AuthorizeProjectTypeScript, (root, selected) =>
            Effect.sync(() => {
              expect({ root, ...selected }).toEqual({
                root: appRoot,
                filePath,
                digest: landofileSourceDigest(new TextEncoder().encode(source)),
              });
              return source;
            }),
          ),
        ),
      );

      expect(error._tag).toBe("LandofileVersionConstraintError");
      if (error._tag !== "LandofileVersionConstraintError") throw new Error("wrong error tag");
      expect(error.constraints).toEqual([{ range: ">=99", source: filePath, layer: "canonical", order: 3 }]);
    } finally {
      process.chdir(previousCwd);
      await rm(appRoot, { recursive: true, force: true });
    }
  });
});

import { literalLandofile } from "../_support/value-contracts.ts";
