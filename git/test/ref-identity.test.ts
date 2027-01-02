import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { exists, mkdir, readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { Effect } from "effect";
import { createWorktreeBranch, publishWorkspaceRefs } from "../src/ref-mutation.ts";
import { pinGitWorktree, pinnedGit } from "../src/worktree-pin.ts";
import { withGitFixture } from "./inert-fixture.ts";

setDefaultTimeout(30_000);

type GitFixture = Parameters<Parameters<typeof withGitFixture>[0]>[0];

const run = Effect.runPromise;
const fixedIdentity = "Lando <lando@lando.invalid>";
const hostileName = "Config Name; echo PWNED; b";
const hostileEmail = "config@example.invalid";

const hostGit = Bun.which("git");
const initHelp = hostGit === null ? "" : Bun.spawnSync([hostGit, "init", "-h"]).stdout.toString();
const formatFlag = initHelp.includes("--ref-storage-format") ? "--ref-storage-format" : "--ref-format";
const layouts = initHelp.includes(formatFlag) ? (["files", "reftable"] as const) : (["files"] as const);

const configureHostileIdentity = async (f: GitFixture, repo: string) => {
  await f.git(repo, "config", "user.name", hostileName);
  await f.git(repo, "config", "user.email", hostileEmail);
  await f.git(repo, "config", "author.name", hostileName);
  await f.git(repo, "config", "author.email", hostileEmail);
  await f.git(repo, "config", "committer.name", hostileName);
  await f.git(repo, "config", "committer.email", hostileEmail);
};

const expectFixedIdentity = (text: string) => {
  expect(text).toContain(fixedIdentity);
  expect(text).not.toContain("PWNED");
  expect(text).not.toContain(hostileEmail);
};

describe.skipIf(hostGit === null)("ref mutation committer identity", () => {
  for (const layout of layouts) {
    for (const operation of ["createWorktreeBranch", "publishWorkspaceRefs"] as const) {
      test(`${operation} writes the fixed identity with ${layout} ref storage`, () =>
        withGitFixture(async (f) => {
          const repo = join(f.root, `repo-${operation}-${layout}`);
          await mkdir(repo);
          await f.git(
            repo,
            "init",
            "-q",
            "--initial-branch=main",
            ...(layout === "reftable" ? [`${formatFlag}=reftable`] : []),
          );
          await f.file(repo, "tracked.txt", "original\n");
          const commit = f.commit(repo, "Initial");
          await configureHostileIdentity(f, repo);
          const assertInert = await f.hostile(repo);
          const branch = "identity";
          const ref = `refs/heads/${branch}`;
          const workspaceRef = "refs/lando/workspaces/identity";
          await run(
            Effect.scoped(
              Effect.gen(function* () {
                const pin = yield* pinGitWorktree(f.host, repo);
                const pinned = yield* pinnedGit(f.host, pin);
                if (operation === "createWorktreeBranch")
                  yield* createWorktreeBranch(pinned, {
                    branch,
                    commit,
                    message: "branch: Created from HEAD",
                  });
                else
                  yield* publishWorkspaceRefs(pinned, [{ ref: workspaceRef, commit, expected: undefined }]);
              }),
            ),
          );
          const targetRef = operation === "createWorktreeBranch" ? ref : workspaceRef;
          const reflog = f.git(repo, "reflog", "show", "--format=%gn <%ge> %gs", targetRef);
          expectFixedIdentity(reflog);
          expect(reflog).toContain(
            operation === "createWorktreeBranch" ? "branch: Created from HEAD" : "lando: fetch workspace",
          );
          expect(f.git(repo, "rev-parse", targetRef)).toBe(commit);
          if (layout === "files") {
            const logFile = join(repo, ".git", "logs", ...targetRef.split("/"));
            expect(await exists(logFile)).toBe(true);
            expectFixedIdentity(await readFile(logFile, "utf8"));
            const refFile = join(repo, ".git", ...targetRef.split("/"));
            expect(await readFile(refFile, "utf8")).toBe(`${commit}\n`);
            expect(await readFile(refFile, "utf8")).not.toContain("PWNED");
          } else {
            for (const name of await readdir(join(repo, ".git", "reftable"))) {
              const bytes = await readFile(join(repo, ".git", "reftable", name));
              expect(bytes.includes(Buffer.from("PWNED"))).toBe(false);
              expect(bytes.includes(Buffer.from(hostileEmail))).toBe(false);
            }
          }
          await assertInert();
        }));
    }
  }
});
