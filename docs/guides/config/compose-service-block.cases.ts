import { expect } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, readdir, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ScenarioContext } from "@lando/core/testing";
import { makeLandoPaths, privateMountsOwnerDir } from "@lando/paths";
import { appIdentityKey } from "@lando/sdk/schema";
import { Effect } from "effect";
import type { GuideCase } from "../../../scripts/guides/guide-case.ts";

const runChecked = Effect.fnUntraced(function* (
  context: ScenarioContext,
  command: string | readonly string[],
  options?: Parameters<ScenarioContext["runCli"]>[1],
) {
  const run = yield* context.runCli(command, options);
  expect(run.exitCode, `${run.command.join(" ")}\n${run.stderr}${run.stdout.slice(0, 2400)}`).toBe(0);
  return run.stdout;
});

const listFiles = async (dir: string): Promise<string[]> => {
  if (!existsSync(dir)) return [];
  const entries = await readdir(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...(await listFiles(full)));
    else files.push(full);
  }
  return files;
};

export const cases: readonly GuideCase[] = [
  {
    id: "configs-file-mode-lifecycle",
    reason:
      "Editing a configs file with mode serves the new content on restart, prunes the old copy, and destroy removes the app's private-mount directory.",
    tags: ["docs", "config", "compose"],
    layer: "e2e",
    timeout: 180_000,
    run: (context) =>
      Effect.gen(function* () {
        const appDir = join(context.testDir, "file-mode-lifecycle");
        const configFile = join(appDir, "demo.conf");
        const canonicalRoot = yield* Effect.promise(async () => {
          await mkdir(appDir, { recursive: true });
          await writeFile(configFile, "version=1\n");
          await writeFile(
            join(appDir, ".lando.yml"),
            `name: file-mode-lifecycle
services:
  worker:
    type: compose
    image: alpine:3.20
    appMount: false
    command: sleep infinity
    configs:
      - source: demo
        target: /etc/demo.conf
        mode: "0444"
configs:
  demo:
    file: ./demo.conf
`,
          );
          return realpath(appDir);
        });

        const { userDataRoot } = makeLandoPaths().roots;
        const ownerDir = privateMountsOwnerDir(userDataRoot, appIdentityKey("owner", canonicalRoot));

        yield* runChecked(context, "lando version", { enter: "file-mode-lifecycle" });
        const checkpoint = yield* context.deferCleanup(
          [context.runCli("lando destroy -y --format=json")],
          true,
        );
        checkpoint();

        yield* runChecked(context, "lando start --format=json");
        const firstRead = yield* runChecked(context, "lando exec worker -- cat /etc/demo.conf");
        expect(firstRead.trim()).toBe("version=1");
        const firstCopies = yield* Effect.promise(() => listFiles(ownerDir));
        expect(firstCopies).toHaveLength(1);

        yield* Effect.promise(() => writeFile(configFile, "version=2\n"));
        yield* runChecked(context, "lando restart --format=json");
        const secondRead = yield* runChecked(context, "lando exec worker -- cat /etc/demo.conf");
        expect(secondRead.trim()).toBe("version=2");
        const secondCopies = yield* Effect.promise(() => listFiles(ownerDir));
        expect(secondCopies).toHaveLength(1);
        expect(secondCopies[0]).not.toBe(firstCopies[0]);

        yield* runChecked(context, "lando destroy -y --format=json");
        expect(existsSync(ownerDir)).toBe(false);
      }),
  },
];
