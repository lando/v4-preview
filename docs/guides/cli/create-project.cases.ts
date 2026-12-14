import { expect } from "bun:test";
import { mkdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { layer as eventLayer } from "@lando/engine/services/event-service";
import { withTemplateRunJournal } from "@lando/engine/template-run/journal";
import { makeLandoPaths } from "@lando/paths";
import { sha256Hex } from "@lando/sdk/digest";
import { appIdentityKey } from "@lando/sdk/schema";
import { PathsService } from "@lando/sdk/services";
import { layerAt } from "@lando/state-store";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Effect, Layer } from "effect";
import type { GuideCase } from "../../../scripts/guides/guide-case.ts";

async function createGitTemplate(root: string): Promise<string> {
  const repo = join(root, "starter");
  await mkdir(join(repo, "files"), { recursive: true });
  await writeFile(
    join(repo, "template.yml"),
    `id: starter
title: Starter
description: Create a readme
version: 1.0.0
questions:
  - name: title
    type: text
    message: Page title
`,
  );
  await writeFile(join(repo, "files", "README.md.tmpl"), "# {{ answers.title }}\n");
  const env = {
    PATH: process.env.PATH,
    HOME: root,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: join(root, "gitconfig"),
    GIT_TERMINAL_PROMPT: "0",
    GIT_AUTHOR_NAME: "Fixture",
    GIT_AUTHOR_EMAIL: "fixture@example.test",
    GIT_COMMITTER_NAME: "Fixture",
    GIT_COMMITTER_EMAIL: "fixture@example.test",
  };
  for (const args of [
    ["init", "-q", "-b", "main", "--template="],
    ["add", "."],
    ["commit", "-qm", "Starter"],
  ]) {
    const git = Bun.spawnSync(["git", ...args], { cwd: repo, env, timeout: 5_000 });
    expect(git.exitCode, git.stderr.toString()).toBe(0);
  }
  return Bun.pathToFileURL(repo).href;
}

const expectMissing = (...paths: readonly string[]) =>
  Effect.promise(async () => {
    for (const path of paths) await expect(stat(path)).rejects.toMatchObject({ code: "ENOENT" });
  });

export const cases: readonly GuideCase[] = [
  {
    id: "git-template-unfinished-run",
    reason: "Prove preview and apply leave unfinished destination state untouched.",
    tags: ["cli", "template", "git"],
    layer: "scenario",
    timeout: 60_000,
    run: (context) =>
      Effect.gen(function* () {
        const root = yield* Effect.promise(() => realpath(context.testDir));
        const locator = yield* Effect.promise(() => createGitTemplate(root));
        const destination = join(root, "project");
        const clean = join(root, "other");
        const dataRoot = join(root, "data");
        const paths = makeLandoPaths({ userDataRoot: dataRoot });
        const runs = join(dataRoot, "template-runs");
        const runDir = join(runs, appIdentityKey("owner", destination));
        const journal = join(runDir, "journal.json");
        const snapshot = join(runDir, "snapshot.git");
        const readJournal = Effect.promise(() => readFile(journal, "utf8"));
        const run = (target: string, ...flags: string[]) =>
          context.runCli(["lando", "create", locator, target, ...flags, "--format=json"], {
            env: { LANDO_USER_DATA_ROOT: dataRoot },
          });

        const preview = yield* run(clean, "--dry-run", "--answer", "title=Welcome");
        expect(preview.exitCode, preview.stdout).toBe(0);
        expect(JSON.parse(preview.stdout).result).toMatchObject({ status: "planned" });
        yield* expectMissing(clean, runs);

        yield* withTemplateRunJournal(destination, (handle) =>
          handle.start({
            inputs: {
              mode: "new",
              templateDigest: sha256Hex("fixture-template"),
              planDigest: sha256Hex("fixture-plan"),
              answerDigest: sha256Hex("fixture-answers"),
            },
            steps: [{ id: "files" }],
          }),
        ).pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.succeed(PathsService, paths),
              layerAt(paths.roots),
              eventLayer,
              PrivateFileAccessService.layer,
            ),
          ),
        );

        const original = yield* readJournal;
        for (const flags of [["--dry-run"], ["--yes"]]) {
          const result = yield* run(destination, ...flags);
          expect(result.exitCode, result.stdout).toBe(1);
          expect(JSON.parse(result.stdout).error).toMatchObject({
            _tag: "TemplateRunStateError",
            destination,
            remediation: "Preserve the project and its journal, or choose another empty destination.",
          });
          expect(yield* readJournal).toBe(original);
        }

        const created = yield* run(clean, "--yes", "--answer", "title=Welcome");
        expect(created.exitCode, created.stdout).toBe(0);
        expect(JSON.parse(created.stdout).result).toMatchObject({ status: "created" });
        expect(yield* Effect.promise(() => readFile(join(clean, "README.md"), "utf8"))).toBe("# Welcome\n");

        const described = yield* run(destination, "--describe");
        expect(described.exitCode, described.stdout).toBe(0);
        const description = JSON.parse(described.stdout).result;
        expect(description).toMatchObject({
          status: "described",
          questions: [{ name: "title", type: "text" }],
        });
        expect(yield* readJournal).toBe(original);

        const envelope = JSON.parse(original);
        const payload = "synthetic private journal payload";
        for (const [data, reason] of [
          [{ ...envelope, data: payload }, "decode"],
          [{ ...envelope, version: envelope.version + 1, data: payload }, "newer-version"],
        ] as const) {
          const unexpected = JSON.stringify(data);
          yield* Effect.promise(() => writeFile(journal, unexpected));
          const refused = yield* run(destination, "--dry-run");
          expect(refused.exitCode, refused.stdout).toBe(1);
          expect(JSON.parse(refused.stdout).error).toMatchObject({ _tag: "StateStoreError", reason });
          expect(refused.stdout + refused.stderr).not.toContain(payload);
          expect(yield* readJournal).toBe(unexpected);

          const stillDescribed = yield* run(destination, "--describe");
          expect(stillDescribed.exitCode, stillDescribed.stdout).toBe(0);
          expect(JSON.parse(stillDescribed.stdout).result).toEqual(description);
          expect(stillDescribed.stdout + stillDescribed.stderr).not.toContain(payload);
          expect(yield* readJournal).toBe(unexpected);
        }

        yield* expectMissing(destination, snapshot);
      }),
  },
];
