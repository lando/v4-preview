import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadAuthoredDocuments } from "@lando/landofile/root-compile";

import type { LandofileShape } from "@lando/sdk/schema";
import type { LandofileService } from "@lando/sdk/services";
import { type Context, Effect } from "effect";
import { loadUserLandofile } from "../../src/landofile/app-resolution.ts";
import { scopedLandofileRuntimeInputs } from "../../src/services/landofile-live.ts";
import { makeTestStateStore } from "../../src/testing/state-store.ts";

test("loadUserLandofile resolves tooling-include-only injected services", async () => {
  // Given an injected Landofile service that declares only a tooling include
  const appRoot = await mkdtemp(join(tmpdir(), "lando-app-resolution-tooling-"));
  const previous = process.cwd();
  try {
    await writeFile(join(appRoot, ".lando.yml"), "name: injected\n", "utf8");
    await writeFile(join(appRoot, "tasks.yml"), "tooling:\n  build:\n    cmd: make\n", "utf8");
    process.chdir(appRoot);
    const shape: LandofileShape = {
      name: "injected",
      includes: [{ kind: "tooling", namespace: "docs", source: "./tasks.yml" }],
    };
    const service = {
      discover: Effect.flatMap(scopedLandofileRuntimeInputs, (inputs) =>
        loadAuthoredDocuments(
          [{ file: join(appRoot, ".lando.yml"), value: shape }],
          { appRoot, file: join(appRoot, ".lando.yml") },
          inputs,
        ),
      ),
    } satisfies Context.Service.Shape<typeof LandofileService>;

    // When the user Landofile is loaded through the injected service path
    const resolved = await Effect.runPromise(
      loadUserLandofile(service).pipe(Effect.provide(makeTestStateStore().layer)),
    );

    // Then the tooling include is resolved instead of returning the injected shape untouched
    expect(resolved.document.tooling?.["docs:build"]?.cmd).toBe("make");
    expect(resolved.document.includes).toBeUndefined();
  } finally {
    process.chdir(previous);
    await rm(appRoot, { recursive: true, force: true });
  }
});
