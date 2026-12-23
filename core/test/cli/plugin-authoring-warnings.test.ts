import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventService, type LandoEvent, type ProcessRunner } from "@lando/sdk/services";
import { Effect } from "effect";
import { pluginBuild } from "../../src/cli/commands/plugin-build";
import { pluginPublish } from "../../src/cli/commands/plugin-publish";
import { pluginTest } from "../../src/cli/commands/plugin-test";
import { parseNpmRegistryConfig } from "../../src/recipes/npm-registry-config";
import { makeTestEventService } from "../../src/testing/test-runtime-events";
import { withProcess } from "../_support/process-runner";
import { emitPluginBuildOutput } from "./_util/plugin-build-emit";

const cases = [
  { name: "build", run: (cwd: string) => pluginBuild({ cwd }) },
  { name: "test", run: (cwd: string) => pluginTest({ cwd }) },
  {
    name: "publish with build and test",
    run: (cwd: string) =>
      pluginPublish({ cwd, dryRun: true, npmConfig: async () => parseNpmRegistryConfig("") }),
  },
  {
    name: "publish with a fresh artifact and no test",
    run: (cwd: string) =>
      pluginPublish({
        cwd,
        dryRun: true,
        noTest: true,
        npmConfig: async () => parseNpmRegistryConfig(""),
      }),
  },
] as const;

test.each(cases)(
  "$name warns once per undeclared destructive verb without importing modules",
  async (row) => {
    const root = await mkdtemp(join(tmpdir(), "lando-plugin-authoring-warnings-"));
    try {
      const importMarker = join(root, "imported");
      await mkdir(join(root, "src"));
      await writeFile(
        join(root, "src/index.ts"),
        `await Bun.write(${JSON.stringify(importMarker)}, "loaded");\n`,
      );
      const manifest = {
        name: "@acme/lando-plugin-warning-fixture",
        version: "1.0.0",
        api: 4,
        entry: "./src/index.ts",
        contributes: {
          commands: [
            { id: "acme:reset", summary: "Reset it." },
            { id: "acme:store:purge", summary: "Purge the store." },
            { id: "acme:remove", summary: "Remove a preview.", destructive: false },
            { id: "acme:rebuild", summary: "Replace it.", destructive: true },
            { id: "acme:clear", summary: "Clear it.", destructive: "when-needed" },
            { id: "acme:delete", summary: "Delete it.", destructive: { acknowledgeWith: "apply" } },
            { id: "acme:reset:preview", summary: "Preview a reset." },
          ],
        },
      };
      await writeFile(
        join(root, "package.json"),
        JSON.stringify({ ...manifest, exports: { ".": manifest.entry }, landoPlugin: manifest }),
      );
      if (row.name === "publish with a fresh artifact and no test") {
        const build = await Effect.runPromise(
          pluginBuild({ cwd: root }).pipe(withProcess(emitPluginBuildOutput)),
        );
        expect(build.exitCode).toBe(0);
      }
      const events: LandoEvent[] = [];

      const operation: Effect.Effect<{ readonly exitCode: number }, unknown, ProcessRunner> = row.run(root);
      const result = await Effect.runPromise(
        operation.pipe(
          withProcess(emitPluginBuildOutput),
          Effect.provideService(EventService, makeTestEventService(events)),
        ),
      );

      expect(result.exitCode).toBe(0);
      expect(await Bun.file(importMarker).exists()).toBe(false);
      expect(
        events
          .filter((event) => event._tag === "message.warn")
          .map(({ code, context }) => ({ code, context })),
      ).toEqual([
        {
          code: "LANDO_PLUGIN_COMMAND_DESTRUCTIVE_UNDECLARED",
          context: expect.objectContaining({ commandId: "acme:reset" }),
        },
        {
          code: "LANDO_PLUGIN_COMMAND_DESTRUCTIVE_UNDECLARED",
          context: expect.objectContaining({ commandId: "acme:store:purge" }),
        },
      ]);
      if (row.name === "publish with build and test")
        expect(result).toMatchObject({ rebuilt: true, tested: true });
      if (row.name === "publish with a fresh artifact and no test")
        expect(result).toMatchObject({ rebuilt: false, tested: false });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);
