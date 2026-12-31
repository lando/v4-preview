import { lstat, readdir, utimes } from "node:fs/promises";
import { join, sep } from "node:path";
import { Effect } from "effect";
import { copyRegular, type openWorktreeView } from "./git-view.ts";
import {
  type Git,
  gitBytes,
  gitFs,
  gitOutput,
  nulBytes,
  nulFields,
  oid,
  optionalStat,
  utf8,
} from "./inert-git.ts";
import { repositoryError } from "./repository-error.ts";
import { readWorktreePath } from "./worktree-paths.ts";
import type { PinnedGit } from "./worktree-pin.ts";

export type Stage = {
  readonly mode: string;
  readonly oid: string;
  readonly stage: string;
  readonly path: string;
};

export const readStagedPaths = (git: Git, head: string, options?: { readonly hideIntentToAdd: true }) =>
  gitBytes(git, [
    "diff-index",
    "--cached",
    ...(options?.hideIntentToAdd ? ["--ita-invisible-in-index"] : []),
    "--name-only",
    "-z",
    "--no-renames",
    "--ignore-submodules=none",
    head,
    "--",
  ]).pipe(Effect.map(nulFields));

export const treeValues = Effect.fnUntraced(function* (git: Git, tree: string) {
  const map = new Map<string, string>();
  for (const item of nulFields(yield* gitBytes(git, ["ls-tree", "-rz", tree]))) {
    const [, mode, id, path] = /^([0-7]{6}) \w+ ([0-9a-f]+)\t(.+)$/su.exec(item) ?? [];
    if (mode === undefined || id === undefined || path === undefined || !oid(id))
      return yield* repositoryError("git-failed", "Git returned an invalid entry in the checkout tree.");
    map.set(path, `${mode} ${id}`);
  }
  return map;
});

export const readStage = Effect.fnUntraced(function* (git: Git) {
  const raw = yield* gitBytes(git, ["ls-files", "--stage", "-z"]);
  const entries: Stage[] = [];
  for (const field of nulFields(raw)) {
    const [, mode, oid, stage, path] =
      /^([0-7]{6}) ([0-9a-f]{40}|[0-9a-f]{64}) ([0-3])\t(.+)$/su.exec(field) ?? [];
    if (
      mode === undefined ||
      oid === undefined ||
      stage === undefined ||
      path === undefined ||
      path
        .split("/")
        .some((part) => part === "" || part === "." || part === ".." || part.toLowerCase() === ".git") ||
      (sep === "\\" &&
        (path.includes("\\") || path.includes(":") || Buffer.from(utf8(path)).toString("latin1") !== path))
    )
      return yield* repositoryError("unsupported-layout", "Git returned an invalid index entry.");
    entries.push({ mode, oid, stage, path });
  }
  return { raw, entries };
});

export const rebuildIndex = Effect.fnUntraced(function* (from: Git, to: Git, root: string) {
  const staged = yield* readStage(from);
  const flags = nulFields(yield* gitBytes(from, ["ls-files", "-v", "-z"]));
  const indexed = new Set(staged.entries.map(({ path }) => path));
  const skip: string[] = [];
  const flagged: string[] = [];
  for (const flag of flags) {
    if (!/^[a-zS] /u.test(flag)) continue;
    const path = flag.slice(2);
    if (!indexed.has(path)) return yield* repositoryError("unstable", "The index changed while it was read.");
    if (/^[Ss]/u.test(flag) && !(yield* readWorktreePath(root, path))) skip.push(path);
    else flagged.push(path);
  }
  yield* gitOutput(to, ["update-index", "-z", "--index-info"], { stdin: staged.raw });
  if (skip.length !== 0)
    yield* gitOutput(to, ["update-index", "--skip-worktree", "-z", "--stdin"], { stdin: nulBytes(skip) });
  return { ...staged, skip, flagged };
});

const setMtimeNoLater = Effect.fnUntraced(function* (path: string, original: bigint) {
  let target = original;
  for (let attempt = 0; attempt < 4; attempt++) {
    const seconds = Number(target) / 1e9;
    yield* gitFs(() => utimes(path, seconds, seconds), "Could not preserve the Git index modification time.");
    const copied = yield* gitFs(
      () => lstat(path, { bigint: true }),
      "Could not inspect the copied Git index.",
    );
    if (copied.mtimeNs <= original) return;
    target -= copied.mtimeNs - original + 1n;
  }
});

const copyIndexFile = Effect.fnUntraced(function* (source: string, target: string) {
  const info = yield* gitFs(() => optionalStat(source), "Could not inspect the Git index.");
  if (info === undefined) return false;
  if (!(yield* copyRegular(source, target))) return false;
  if (info.mtimeNs > 0n) yield* setMtimeNoLater(target, info.mtimeNs);
  return true;
});

export const copyWorktreeIndex = Effect.fnUntraced(function* (
  repo: PinnedGit,
  view: Effect.Success<ReturnType<typeof openWorktreeView>>,
) {
  const original = view.index("original-index");
  const copied = yield* copyIndexFile(join(repo.pin.gitDir, "index"), join(view.dir, "original-index"));
  if (copied) {
    const names = yield* gitFs(() => readdir(repo.pin.gitDir), "Could not inspect split-index metadata.");
    for (const name of names)
      if (/^sharedindex\.[0-9a-f]+$/u.test(name))
        yield* copyIndexFile(join(repo.pin.gitDir, name), join(view.dir, name));
  }
  const staged = yield* rebuildIndex(original, view.git, repo.pin.root);
  return { ...staged, original };
});
