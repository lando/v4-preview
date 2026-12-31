import { spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import { basename, join } from "node:path";
import { removeWorkspaceRepository } from "@lando/git/workspace-repository";
import { GitWorktreePin } from "@lando/git/worktree-pin";
import { Effect, Schema } from "effect";

const [encoded, token, removal, disposable, moment] = process.argv.slice(2);
if (!encoded || !token || !removal || !disposable || !moment)
  throw new Error("Expected workspace removal arguments");

const die = (): never => {
  process.kill(process.pid, "SIGKILL");
  throw new Error("still alive");
};

const { rename, rm } = fs;
let verified = false;
spyOn(fs, "rename").mockImplementation(async (from, to) => {
  if (moment === "before the first rename" && basename(String(to)) === removal) die();
  await rename(from, to);
  if (moment === "after the first rename" && basename(String(to)) === removal) die();
  verified ||= basename(String(to)) === disposable;
  if (moment === "after the second rename" && verified) die();
});
spyOn(fs, "rm").mockImplementation(async (path, options) => {
  if (moment === "halfway through the delete" && verified) {
    await rm(join(String(path), ".git"), { recursive: true });
    die();
  }
  await rm(path, options);
});

await Effect.runPromise(
  removeWorkspaceRepository({
    pin: Schema.decodeUnknownSync(GitWorktreePin)(JSON.parse(encoded)),
    token,
    check: Effect.void,
  }),
);
