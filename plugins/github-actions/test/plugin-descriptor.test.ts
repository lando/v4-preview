import { expect, it } from "bun:test";
import { resolve } from "node:path";
import { PluginManifest } from "@lando/sdk/schema";
import { runPluginContract } from "@lando/sdk/test";
import { Effect, Schema } from "effect";
import packageJson from "../package.json";
import * as entry from "../src/index.ts";

it("registers a valid descriptor and a lazy command per contributed id", async () => {
  await Effect.runPromise(runPluginContract({ manifest: entry.manifest }));
  const ids = entry.manifest.contributes?.commands?.map((command) => command.id);
  expect(ids).toEqual(["github-actions:list", "github-actions:plan"]);
  for (const id of ids ?? []) {
    const command = await entry.plugin.commands?.get(id)?.();
    expect(command?.id).toBe(id);
    expect(command?.bootstrap).toBe("minimal");
  }
});

it("ships matching installed-loader, YAML, and exported manifests", async () => {
  const yaml = Bun.YAML.parse(await Bun.file(resolve(import.meta.dir, "../plugin.yaml")).text());
  const strict = Schema.decodeUnknownSync(PluginManifest);
  const sourceManifest = strict(packageJson.landoPlugin, { onExcessProperty: "error" });
  const { entry: _entry, ...descriptorManifest } = sourceManifest;
  expect(strict(yaml, { onExcessProperty: "error" })).toEqual(sourceManifest);
  expect(descriptorManifest).toEqual(entry.manifest);
});

it("publishes only inspection, planning, and git comparison operations and exact language pins", async () => {
  const operations = await import("@lando/github-actions/operations");
  expect(Object.keys(operations).sort()).toEqual(["listWorkflows", "planWorkflows", "readGitChanges"]);
  expect(Object.keys(packageJson.exports).sort()).toEqual([".", "./errors", "./operations", "./schema"]);
  expect(packageJson.dependencies["@actions/workflow-parser"]).toBe("0.3.61");
  expect(packageJson.dependencies.yaml).toBe("2.9.1");
  expect(
    Object.keys(packageJson.dependencies)
      .filter((name) => name.startsWith("@lando/"))
      .sort(),
  ).toEqual(["@lando/git", "@lando/sdk"]);
});

it("keeps parser, planner, and filesystem implementations outside the root and both help closures", async () => {
  const build = await Bun.build({
    entrypoints: [
      resolve(import.meta.dir, "../src/index.ts"),
      resolve(import.meta.dir, "../src/command.ts"),
      resolve(import.meta.dir, "../src/plan-command.ts"),
    ],
    target: "bun",
    metafile: true,
    external: ["effect", "@lando/sdk/*"],
    plugins: [
      {
        name: "static-help-closure",
        setup(builder) {
          builder.onResolve({ filter: /.*/ }, (args) =>
            args.kind === "dynamic-import" ? { path: args.path, external: true } : undefined,
          );
        },
      },
    ],
  });
  expect(build.success).toBe(true);
  const inputs = Object.keys(build.metafile?.inputs ?? {});
  expect(inputs.some((path) => path.endsWith("/src/command.ts"))).toBe(true);
  expect(inputs.some((path) => path.endsWith("/src/plan-command.ts"))).toBe(true);
  expect(
    inputs.filter((path) =>
      /(?:@actions|\/yaml\/|acquisition|inspect\.ts|preflight|bounded-read|src\/plan\.ts|plan-admission|intent\.ts|schedule\.ts)/u.test(
        path,
      ),
    ),
  ).toEqual([]);
});
