import { readFile, readdir, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { Effect } from "effect";
import { type InertGitHost, displayGitPath, gitFs, optionalStat, pathBytes, utf8 } from "./inert-git.ts";
import { repositoryError } from "./repository-error.ts";
import type { Stage } from "./worktree-index.ts";
import { readWorktreePath } from "./worktree-paths.ts";
import { type PinnedGit, openGitWorktreeAt } from "./worktree-pin.ts";

export type GitlinkChange =
  | { readonly kind: "remove"; readonly path: string }
  | { readonly kind: "write"; readonly path: string; readonly commit: string; readonly dirty: boolean };

/** The names of the submodules whose Git data the repository still holds, and any other file kept among them. */
export const readSubmoduleMetadata = Effect.fnUntraced(function* (gitDir: string) {
  const modules = join(gitDir, "modules");
  const metadata = yield* gitFs(() => optionalStat(modules), "Could not inspect submodule metadata.");
  if (metadata === undefined) return [];
  if (!metadata.isDirectory())
    return yield* repositoryError("git-redirected", "The repository's submodule metadata is redirected.");
  return yield* gitFs(async (signal) => {
    const names: string[] = [];
    // A submodule's name can contain slashes, which puts its repository further down.
    const walk = async (folder: string) => {
      signal.throwIfAborted();
      const path = pathBytes(modules, folder);
      const children = (await readdir(path, { encoding: "buffer" })).map((name) => name.toString("latin1"));
      if (folder !== "" && ["HEAD", "objects", "refs"].every((name) => children.includes(name))) {
        names.push(folder);
        return;
      }
      for (const child of children) {
        const name = folder === "" ? child : `${folder}/${child}`;
        if ((await optionalStat(pathBytes(modules, name)))?.isDirectory() === true) await walk(name);
        else names.push(name);
      }
    };
    await walk("");
    return names;
  }, "Could not list submodule metadata.");
});

export const readSubmodule = Effect.fnUntraced(function* (host: InertGitHost, repo: PinnedGit, link: Stage) {
  const item = yield* readWorktreePath(repo.pin.root, link.path);
  if (item === undefined) return { kind: "missing" } as const;
  const label = displayGitPath(link.path);
  if (!item.isDirectory())
    return yield* repositoryError("unrepresentable", "A submodule path was replaced by a file.", [label]);
  const gitFile = yield* readWorktreePath(repo.pin.root, `${link.path}/.git`);
  if (gitFile === undefined) {
    const names = yield* gitFs(
      () => readdir(pathBytes(repo.pin.root, link.path), { encoding: "buffer" }),
      "Could not list files in an uninitialized submodule.",
    );
    return { kind: "empty", files: names.map((name) => `${link.path}/${name.toString("latin1")}`) } as const;
  }
  const redirect = repositoryError(
    "git-redirected",
    "A submodule's Git metadata does not point back to its checkout.",
    [label],
  );
  const path = utf8(link.path);
  if (Buffer.from(path).toString("latin1") !== link.path) return yield* redirect;
  const root = join(repo.pin.root, path);
  let gitDir = join(root, ".git");
  if (gitFile.isFile()) {
    const content = yield* gitFs(
      (signal) => readFile(gitDir, { encoding: "utf8", signal }),
      redirect.message,
      redirect.reason,
    );
    const [, target] = /^gitdir: ([^\r\n\0]+)\r?\n?$/u.exec(content) ?? [];
    if (target === undefined) return yield* redirect;
    const parent = join(repo.pin.gitDir, "modules");
    const lexical = resolve(root, target);
    const rel = relative(parent, lexical);
    if (rel === "" || isAbsolute(rel) || rel.split(sep)[0] === "..") return yield* redirect;
    gitDir = yield* gitFs(() => realpath(lexical), redirect.message, redirect.reason);
    if (relative(lexical, gitDir) !== "") return yield* redirect;
  } else if (!gitFile.isDirectory()) return yield* redirect;
  if (yield* gitFs(() => optionalStat(join(gitDir, "commondir")), redirect.message, redirect.reason))
    return yield* redirect;
  const submodule = yield* openGitWorktreeAt(host, { root, gitDir, commonDir: gitDir });
  if (gitFile.isFile() && !submodule.configuredWorktree) return yield* redirect;
  return { kind: "populated", repo: submodule } as const;
});
