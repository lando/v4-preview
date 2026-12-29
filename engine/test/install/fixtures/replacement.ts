import { expect } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProcessRunner } from "@lando/sdk/services";
import { Effect } from "effect";
import { type ReplacementLocation, replaceExecutable } from "../../../src/install/replace-executable";
import * as BunProcessRunner from "../../../src/services/process-runner";

export const build = (version: number) => new TextEncoder().encode(`#!/bin/sh\nprintf '4.0.${version}\\n'\n`);

export const fixture = async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-replace-executable-"));
  const directory = join(root, "bin");
  const live = join(directory, "lando");
  const workspace = join(directory, ".lando-install");
  const location: ReplacementLocation = {
    recordFile: join(root, "install", "record.json"),
    pluginsRoot: join(root, "plugins"),
    platform: process.platform,
    arch: process.arch,
  };
  const run = <A, E>(operation: Effect.Effect<A, E, ProcessRunner>) =>
    Effect.runPromise(Effect.provide(operation, BunProcessRunner.layer));
  const install = async (version: number, allowDowngrade = false, target = directory) => {
    const source = join(root, `download-${version}`);
    await writeFile(source, build(version));
    return run(
      replaceExecutable(location, {
        kind: "install",
        directory: target,
        defaultDirectory: directory,
        source,
        version: `4.0.${version}`,
        allowDowngrade,
      }),
    );
  };
  const update = (version: number) =>
    replaceExecutable(location, { kind: "update", version: `4.0.${version}`, bytes: build(version) });
  const rollback = (dryRun = false) => run(replaceExecutable(location, { kind: "rollback", dryRun }));
  const version = async () => {
    const child = Bun.spawn([live, "--version"], { stdout: "pipe", env: process.env });
    const version = await new Response(child.stdout).text();
    expect(await child.exited).toBe(0);
    return version.trim();
  };
  return {
    root,
    directory,
    live,
    workspace,
    location,
    install,
    update,
    rollback,
    run,
    version,
    async [Symbol.asyncDispose]() {
      await rm(root, { recursive: true, force: true });
    },
  };
};
