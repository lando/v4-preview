import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PLUGIN_NEW_TEMPLATE_IDS, materializePluginScaffold } from "@lando/engine/operations/plugin-scaffold";
import { Effect } from "effect";

import {
  authoringManifestPins,
  loadAuthoringKitSource,
  preparePluginAuthoring,
} from "../../src/plugins/authoring-kit";

/** The project runs with an empty PATH, so nothing may resolve a host toolchain. */
const isolated = (): Record<string, string> => ({
  ...Object.fromEntries(
    Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined),
  ),
  PATH: "",
});

const run = async (
  argv: readonly string[],
  cwd: string,
): Promise<{ readonly code: number; readonly output: string }> => {
  const proc = Bun.spawn([process.execPath, ...argv], {
    cwd,
    env: isolated(),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  return { code, output: `${stdout}${stderr}` };
};

describe("self-contained plugin authoring", () => {
  test.each(PLUGIN_NEW_TEMPLATE_IDS)(
    "%s compiles and tests with only the dependency tree Lando installs",
    async (template) => {
      // Given: a project scaffolded into a directory outside any workspace, with no host toolchain.
      const root = await mkdtemp(join(tmpdir(), "lando-authoring-e2e-"));
      try {
        const source = await Effect.runPromise(loadAuthoringKitSource(root));
        const descriptor = source.plan.descriptor;
        await materializePluginScaffold({
          name: "@acme/lando-plugin-demo",
          destination: root,
          template,
          cspace: "acme",
          description: "Authoring integration fixture",
          authoring: authoringManifestPins(descriptor),
        });

        // When: Lando prepares the project and the author runs the generated scripts.
        const prepared = await Effect.runPromise(preparePluginAuthoring(root, { source }));
        const typecheck = await run(["run", "typecheck"], root);
        const tests = await run(["test", "./test/plugin.test.ts"], root);

        // Then
        expect(prepared).toMatchObject({ kind: "managed", changed: true });
        expect(typecheck.code, typecheck.output).toBe(0);
        expect(tests.code).toBe(0);
        expect(tests.output).toContain("2 pass");
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
    180_000,
  );

  test("a clone without node_modules rehydrates from the vendored SDK on the first run", async () => {
    // Given: a prepared project whose dependency tree was deleted, as a fresh clone would have it.
    const root = await mkdtemp(join(tmpdir(), "lando-authoring-rehydrate-"));
    try {
      const source = await Effect.runPromise(loadAuthoringKitSource(root));
      const descriptor = source.plan.descriptor;
      await materializePluginScaffold({
        name: "@acme/lando-plugin-demo",
        destination: root,
        template: "bare",
        cspace: "acme",
        description: "Authoring integration fixture",
        authoring: authoringManifestPins(descriptor),
      });
      await Effect.runPromise(preparePluginAuthoring(root, { source }));
      const vendorBefore = await Bun.file(
        join(root, "vendor", `lando-sdk-${descriptor.sdkDigest}.tgz`),
      ).arrayBuffer();
      await rm(join(root, "node_modules"), { recursive: true, force: true });

      // When
      const prepared = await Effect.runPromise(preparePluginAuthoring(root, { source }));
      const typecheck = await run(["run", "typecheck"], root);

      // Then: the dependency tree comes back, and the vendored archive is the same bytes.
      expect(prepared).toMatchObject({ kind: "managed", changed: true });
      expect(typecheck.code).toBe(0);
      expect(
        new Uint8Array(
          await Bun.file(join(root, "vendor", `lando-sdk-${descriptor.sdkDigest}.tgz`)).arrayBuffer(),
        ),
      ).toEqual(new Uint8Array(vendorBefore));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 180_000);
});
