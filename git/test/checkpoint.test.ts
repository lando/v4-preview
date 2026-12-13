import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as git from "isomorphic-git";
import { captureCheckpointTree } from "../src/checkpoint.ts";

const fixture = async () => {
  const base = await fs.realpath(await fs.mkdtemp(join(tmpdir(), "lando-git-checkpoint-")));
  const root = join(base, "project");
  const gitdir = join(base, "snapshot.git");
  await fs.mkdir(root);
  await fs.mkdir(gitdir, { mode: 0o700 });
  return {
    base,
    root,
    gitdir,
    [Symbol.asyncDispose]: () => fs.rm(base, { recursive: true, force: true }),
  };
};

test("captures ordinary and managed ignored files without using the project's Git metadata", async () => {
  await using box = await fixture();
  const { root, gitdir } = box;
  await fs.writeFile(join(root, ".gitignore"), "cache/\n*.ignored\n");
  await fs.writeFile(join(root, "run.sh"), "hello\n", { mode: 0o755 });
  await fs.mkdir(join(root, "cache"));
  await fs.writeFile(join(root, "cache", "managed.txt"), "captured\n", { mode: 0o640 });
  await fs.writeFile(join(root, "cache", "other.txt"), "leave it\n");
  await fs.writeFile(join(root, "other.ignored"), "leave it too\n");
  await fs.mkdir(join(root, "empty"), { mode: 0o751 });
  await fs.mkdir(join(root, "nested"));
  await fs.writeFile(join(root, "nested", ".git"), "gitdir: ../nothing\n");
  await fs.writeFile(join(root, "nested", "private.txt"), "nested bytes\n");
  await git.init({ fs, dir: root, defaultBranch: "main" });
  await git.add({ fs, dir: root, filepath: "run.sh" });
  // Existing tracked entries still do not override ignore rules in the snapshot.
  await git.add({ fs, dir: root, filepath: "other.ignored", force: true });
  const index = await fs.readFile(join(root, ".git", "index"));
  const head = await fs.readFile(join(root, ".git", "HEAD"));
  const observed = await captureCheckpointTree({ root, gitdir, managedPaths: ["cache/managed.txt"] });
  const store = { fs, gitdir };
  const tree = await git.readTree({ ...store, oid: observed.checkpoint.ref });
  expect(tree.tree.map(({ path }) => path)).toEqual([".gitignore", "cache", "empty", "run.sh"]);
  const captured = await git.readBlob({
    ...store,
    oid: observed.checkpoint.ref,
    filepath: "cache/managed.txt",
  });
  expect(new TextDecoder().decode(captured.blob)).toBe("captured\n");
  expect(observed.checkpoint.emptyDirectories).toEqual(["empty"]);
  expect(observed.excluded).toEqual(["cache/other.txt", "nested", "other.ignored"]);
  if (process.platform !== "win32") {
    expect(observed.checkpoint.modes["run.sh"]).toBe(0o755);
    expect(observed.checkpoint.modes["cache/managed.txt"]).toBe(0o640);
    expect(observed.checkpoint.modes.empty).toBe(0o751);
  }
  expect(await fs.readFile(join(root, ".git", "index"))).toEqual(index);
  expect(await fs.readFile(join(root, ".git", "HEAD"))).toEqual(head);
  expect(await fs.readFile(join(root, "nested", "private.txt"), "utf8")).toBe("nested bytes\n");
  expect(await captureCheckpointTree({ root, gitdir, managedPaths: ["cache/managed.txt"] })).toEqual(
    observed,
  );
});

test("refuses in-project storage and unsafe managed paths before initializing Git", async () => {
  await using box = await fixture();
  const localStorage = join(box.root, "snapshot.git");
  await fs.mkdir(localStorage);
  await expect(
    captureCheckpointTree({ root: box.root, gitdir: localStorage, managedPaths: [] }),
  ).rejects.toThrow("outside the project");
  await expect(
    captureCheckpointTree({ root: box.root, gitdir: box.gitdir, managedPaths: ["dir/../.git/index"] }),
  ).rejects.toThrow("Invalid managed checkpoint path");
  expect(await fs.readdir(localStorage)).toEqual([]);
  expect(await fs.readdir(box.gitdir)).toEqual([]);
});

test("keeps symbolic links out of the object store and honors pre-cancelled capture", async () => {
  await using box = await fixture();
  const outside = join(box.base, "outside");
  await fs.mkdir(outside);
  await fs.writeFile(join(outside, "private.txt"), "outside bytes");
  await fs.symlink(outside, join(box.root, "link"), process.platform === "win32" ? "junction" : "dir");
  const options = { root: box.root, gitdir: box.gitdir, managedPaths: ["link/private.txt"] };
  await expect(captureCheckpointTree({ ...options, signal: AbortSignal.abort() })).rejects.toThrow();
  expect(await fs.readdir(box.gitdir)).toEqual([]);
  const result = await captureCheckpointTree(options);
  expect(result.excluded).toEqual(["link"]);
  expect((await git.readTree({ fs, gitdir: box.gitdir, oid: result.checkpoint.ref })).tree).toEqual([]);
});

test("records an absent destination without creating it", async () => {
  await using box = await fixture();
  const root = join(box.base, "not-created");
  const result = await captureCheckpointTree({ root, gitdir: box.gitdir, managedPaths: [] });
  expect((await git.readTree({ fs, gitdir: box.gitdir, oid: result.checkpoint.ref })).tree).toEqual([]);
  expect(await fs.readdir(box.base)).not.toContain("not-created");
});

test("does not read ignore rules from a symbolic link outside the project", async () => {
  await using box = await fixture();
  const rules = join(box.base, "outside-rules");
  await fs.writeFile(rules, "normal.txt\n");
  await fs.writeFile(join(box.root, "normal.txt"), "ordinary bytes");
  try {
    await fs.symlink(rules, join(box.root, ".gitignore"), "file");
  } catch (cause) {
    if (process.platform === "win32" && cause instanceof Error && "code" in cause && cause.code === "EPERM")
      return;
    throw cause;
  }
  await expect(
    captureCheckpointTree({ root: box.root, gitdir: box.gitdir, managedPaths: [] }),
  ).rejects.toThrow("Checkpoint path changed");
});

test("refuses to write through redirected object storage", async () => {
  await using box = await fixture();
  const outside = join(box.base, "outside");
  await fs.mkdir(outside);
  await fs.symlink(outside, join(box.gitdir, "objects"), process.platform === "win32" ? "junction" : "dir");
  await fs.writeFile(join(box.root, "ordinary.txt"), "never written outside the store");
  await expect(
    captureCheckpointTree({ root: box.root, gitdir: box.gitdir, managedPaths: [] }),
  ).rejects.toThrow("Checkpoint path changed");
  expect(await fs.readdir(outside)).toEqual([]);
});

test("records a directory whose children are all excluded as empty in the checkpoint", async () => {
  await using box = await fixture();
  const folder = join(box.root, "settings");
  await fs.mkdir(folder);
  await fs.writeFile(join(box.root, ".gitignore"), "*.local\n");
  await fs.writeFile(join(folder, "user.local"), "preserve this outside the snapshot");
  const snapshot = await captureCheckpointTree({ root: box.root, gitdir: box.gitdir, managedPaths: [] });
  expect(snapshot.checkpoint.emptyDirectories).toEqual(["settings"]);
  expect(snapshot.excluded).toEqual(["settings/user.local"]);
  expect(await fs.readFile(join(folder, "user.local"), "utf8")).toBe("preserve this outside the snapshot");
});
