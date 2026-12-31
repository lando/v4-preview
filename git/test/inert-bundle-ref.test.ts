import { describe, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import { access, readFile, rename, symlink } from "node:fs/promises";
import { join } from "node:path";
import { ProcessExecError } from "@lando/sdk/errors";
import { Deferred, Effect, Exit, Fiber } from "effect";
import { createGitBundle, quarantineGitBundle } from "../src/bundle.ts";
import type { InertGitHost } from "../src/inert-git.ts";
import { setWorkspaceRefs } from "../src/ref-mutation.ts";
import { pinGitWorktree } from "../src/worktree-pin.ts";
import { withGitFixture } from "./inert-fixture.ts";

// Each case starts many Git processes, which is slow on Windows.
setDefaultTimeout(30_000);

const run = Effect.runPromise;
const ref = "refs/lando/workspaces/incoming";

describe.skipIf(Bun.which("git") === null)("inert Git bundle ref import", () => {
  test.each(["missing", "error", "interrupted", "concurrent move"] as const)(
    "rolls a published ref back only when its commit proves incomplete: %s",
    (failure) =>
      withGitFixture(async (f) => {
        const source = await f.init("source");
        const target = await f.init("target");
        await f.file(source, "incoming", "new\n");
        await f.file(target, "existing", "old\n");
        const commit = f.commit(source);
        const previous = f.commit(target);
        await f.file(target, "existing", "concurrent\n");
        const concurrent = f.commit(target);
        const expectedOld = failure === "missing" ? undefined : previous;
        if (expectedOld !== undefined) f.git(target, "update-ref", ref, expectedOld);
        const from = await run(pinGitWorktree(f.host, source));
        const to = await run(pinGitWorktree(f.host, target));
        const checking = Deferred.makeUnsafe<void>();
        let published = false;
        const runner: InertGitHost["runner"] = f.host.runner;
        const host: InertGitHost = {
          ...f.host,
          runner: {
            ...runner,
            run: (request) => {
              if (request.args.includes("update-ref")) published = true;
              if (failure === "concurrent move" && published && request.args.includes("--objects"))
                f.git(target, "update-ref", ref, concurrent);
              if (!published || !request.args.includes("--objects")) return runner.run(request);
              switch (failure) {
                case "missing":
                case "concurrent move":
                  return runner.run({ ...request, stdin: `${"0".repeat(commit.length)}\n` });
                case "error":
                  return Effect.fail(
                    new ProcessExecError({
                      cmd: request.cmd,
                      message: "Unavailable Git process.",
                      remediation: "Retry.",
                    }),
                  );
                case "interrupted":
                  return Deferred.succeed(checking, undefined).pipe(Effect.andThen(Effect.never));
              }
            },
          },
        };
        const importBundle = Effect.scoped(
          Effect.gen(function* () {
            const bundle = yield* createGitBundle(f.host, from, {
              commits: [commit],
              have: [],
              maxBytes: 65536,
            });
            if (bundle.transfer !== "bundle") throw new Error("Expected a bundle");
            const verified = yield* quarantineGitBundle({
              host,
              pin: to,
              bundle: Bun.file(bundle.path).stream(),
              commits: [commit],
              sha256: bundle.sha256,
              maxBytes: bundle.bytes,
              maxExpandedBytes: 65536,
            });
            yield* verified.import([{ ref, commit, expected: expectedOld }]);
          }),
        );
        if (failure === "interrupted") {
          const fiber = Effect.runFork(importBundle);
          try {
            await run(Deferred.await(checking).pipe(Effect.timeout("20 seconds")));
            expect(f.git(target, "rev-parse", ref)).toBe(commit);
          } finally {
            await run(Fiber.interrupt(fiber));
          }
          expect(Exit.hasInterrupts(await run(Fiber.await(fiber)))).toBe(true);
        } else {
          await expect(run(importBundle)).rejects.toMatchObject({
            reason: failure === "error" ? "git-failed" : "incomplete-history",
          });
        }
        expect(f.git(target, "for-each-ref", "--format=%(objectname)", ref)).toBe(
          { missing: "", error: commit, interrupted: commit, "concurrent move": concurrent }[failure],
        );
      }),
  );

  const git = Bun.which("git");
  const initHelp = git === null ? "" : Bun.spawnSync([git, "init", "-h"]).stdout.toString();
  const formatFlag = initHelp.includes("--ref-storage-format") ? "--ref-storage-format" : "--ref-format";
  for (const layout of [
    "main",
    "linked",
    "compacted meanwhile",
    "redirected directory",
    "redirected list",
    "redirected table",
    "malformed list",
    "configured path",
  ] as const) {
    const redirected = layout.startsWith("redirected");
    test.skipIf(!initHelp.includes(formatFlag) || (redirected && process.platform === "win32"))(
      `guards reftable ref mutation: ${layout}`,
      () =>
        withGitFixture(async (f) => {
          const repo = join(f.root, "table");
          const linked = join(f.root, "linked");
          f.git(f.root, "init", "-q", `${formatFlag}=reftable`, repo);
          await f.file(repo, "file", "kept\n");
          const commit = f.commit(repo);
          if (layout === "linked") f.git(repo, "worktree", "add", "--quiet", linked);
          const pin = await run(pinGitWorktree(f.host, layout === "linked" ? linked : repo));
          const tableDir = join(pin.commonDir, "reftable");
          const list = join(tableDir, "tables.list");
          const nativeConfig = join(pin.commonDir, "config");
          const moveAside = async (path: string) => {
            const outside = join(f.root, "outside");
            await rename(path, outside);
            await symlink(outside, path);
          };

          switch (layout) {
            case "main":
            case "linked":
              await run(setWorkspaceRefs(f.host, pin, [{ ref, commit, expected: undefined }]));
              expect(f.git(repo, "for-each-ref", "--format=%(objectname)", ref)).toBe(commit);
              return;
            case "compacted meanwhile": {
              const read = fs.readFile;
              let compacted = false;
              const readList = async (...args: Parameters<typeof read>) => {
                const text = await read(...args);
                if (compacted || args[0] !== list) return text;
                compacted = true;
                const before = await fs.readdir(tableDir);
                f.git(repo, "update-ref", "refs/heads/other", commit);
                f.git(repo, "pack-refs", "--all");
                expect(await fs.readdir(tableDir)).not.toEqual(expect.arrayContaining(before));
                return text;
              };
              const spy = spyOn(fs, "readFile").mockImplementation(readList as typeof read);
              try {
                await run(setWorkspaceRefs(f.host, pin, [{ ref, commit, expected: undefined }]));
              } finally {
                spy.mockRestore();
              }
              expect(compacted).toBe(true);
              expect(f.git(repo, "for-each-ref", "--format=%(objectname)", ref)).toBe(commit);
              return;
            }
            case "redirected directory":
              await moveAside(tableDir);
              break;
            case "redirected list":
              await moveAside(list);
              break;
            case "redirected table": {
              const [first] = (await readFile(list, "utf8")).split("\n");
              if (first === undefined || first === "") throw new Error("Expected a real reftable");
              await moveAside(join(tableDir, first));
              break;
            }
            case "malformed list":
              await f.file(tableDir, "tables.list", "../outside.ref\n");
              break;
            case "configured path": {
              const include = await f.file(f.root, "include.config", "[extensions]\nrefStorage = reftable\n");
              const outside = join(f.root, "outside");
              f.git(repo, "config", "--file", nativeConfig, "include.path", include);
              f.git(repo, "config", "--file", nativeConfig, "extensions.refstorage", `reftable://${outside}`);
              // Git versions that do not know this form refuse to run in the repository at all.
              await expect(
                run(setWorkspaceRefs(f.host, pin, [{ ref, commit, expected: undefined }])),
              ).rejects.toMatchObject({
                reason: expect.stringMatching(/^(?:unsupported-layout|git-failed)$/u),
              });
              await expect(access(outside)).rejects.toMatchObject({ code: "ENOENT" });
              return;
            }
          }
          await expect(
            run(setWorkspaceRefs(f.host, pin, [{ ref, commit, expected: undefined }])),
          ).rejects.toMatchObject({
            reason: redirected ? "git-redirected" : "unsupported-layout",
          });
        }),
    );
  }
});
