import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as git from "isomorphic-git";
import { captureCheckpointTree, readCheckpointContents, readCheckpointManifest } from "../src/checkpoint.ts";

const modeAt = (modes: Readonly<Record<string, number>>, path: string) => {
  const mode = modes[path];
  if (mode === undefined) throw new Error(`Fixture checkpoint missing ${path}`);
  return mode;
};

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

test("bounds checkpoint export bytes while leaving inspection available", async () => {
  await using box = await fixture();
  const { root, gitdir } = box;
  const path = join(root, "README.md");
  await fs.writeFile(path, Buffer.alloc(9 * 1024 * 1024, 0x41));
  const { checkpoint } = await captureCheckpointTree({ root, gitdir, managedPaths: [] });
  const options = { root, gitdir, checkpoint };
  expect((await readCheckpointManifest(options)).map(({ path }) => path)).toEqual(["README.md"]);
  await expect(readCheckpointContents(options)).rejects.toThrow("could not be read safely");
});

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
  if (process.platform !== "win32") {
    await fs.chmod(join(root, "run.sh"), 0o755);
    await fs.chmod(join(root, "cache", "managed.txt"), 0o640);
    await fs.chmod(join(root, "empty"), 0o751);
  }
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
  expect(observed.checkpoint.exportScope).toEqual({
    allowed: 0,
    excluded: 3,
    protected: 5,
  });
  const manifest = await readCheckpointManifest({ root, gitdir, checkpoint: observed.checkpoint });
  expect(manifest.map(({ path }) => path)).toEqual([
    ".gitignore",
    "cache",
    "cache/managed.txt",
    "empty",
    "run.sh",
  ]);
  expect(manifest).toContainEqual({
    kind: "file",
    path: "cache/managed.txt",
    oid: captured.oid,
    mode: modeAt(observed.checkpoint.modes, "cache/managed.txt"),
  });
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

test("captures names that differ in case from project ignore rules", async () => {
  await using box = await fixture();
  const { root, gitdir } = box;
  await fs.writeFile(join(root, ".gitignore"), "build/\n*.log\n");
  await fs.mkdir(join(root, "Build"));
  await fs.writeFile(join(root, "Build", "Release.php"), "release");
  await fs.writeFile(join(root, "CHANGES.LOG"), "changelog");
  await fs.writeFile(join(root, "trace.log"), "ignored");

  const { checkpoint } = await captureCheckpointTree({ root, gitdir, managedPaths: [] });
  const captured = await readCheckpointManifest({ root, gitdir, checkpoint });

  expect(captured.filter(({ kind }) => kind === "file").map(({ path }) => path)).toEqual([
    ".gitignore",
    "Build/Release.php",
    "CHANGES.LOG",
  ]);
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
  expect(await readCheckpointManifest({ root, gitdir: box.gitdir, checkpoint: result.checkpoint })).toEqual(
    [],
  );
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

test("refuses a nested directory in place of a regular ignore file", async () => {
  await using box = await fixture();
  const { root, gitdir } = box;
  await fs.mkdir(join(root, "nested", ".gitignore"), { recursive: true });
  await fs.writeFile(join(root, "nested", "ordinary.txt"), "ordinary bytes");

  await expect(captureCheckpointTree({ root, gitdir, managedPaths: [] })).rejects.toThrow("regular file");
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

test("a captured empty tree does not expose or remove its excluded children", async () => {
  await using box = await fixture();
  const folder = join(box.root, "settings");
  await fs.mkdir(folder);
  await fs.writeFile(join(box.root, ".gitignore"), "*.local\n");
  await fs.writeFile(join(folder, "user.local"), "preserve this outside the snapshot");
  const snapshot = await captureCheckpointTree({ root: box.root, gitdir: box.gitdir, managedPaths: [] });
  expect(snapshot.checkpoint.emptyDirectories).toEqual(["settings"]);
  expect(snapshot.excluded).toEqual(["settings/user.local"]);
  const entries = await readCheckpointManifest({
    root: box.root,
    gitdir: box.gitdir,
    checkpoint: snapshot.checkpoint,
  });
  expect(entries.map(({ path }) => path)).toEqual([".gitignore", "settings"]);
  expect(await fs.readdir(folder)).toEqual(["user.local"]);
  expect(await fs.readFile(join(folder, "user.local"), "utf8")).toBe("preserve this outside the snapshot");
});

test("inspects a retained checkpoint in parent-first order without reading or rewriting the project", async () => {
  await using box = await fixture();
  const { root, gitdir } = box;
  await fs.mkdir(join(root, "dir"));
  await fs.mkdir(join(root, "dir", "empty"));
  await fs.writeFile(join(root, "dir", "tool"), "fixture bytes");
  if (process.platform !== "win32") {
    await fs.chmod(join(root, "dir"), 0o751);
    await fs.chmod(join(root, "dir", "empty"), 0o700);
    await fs.chmod(join(root, "dir", "tool"), 0o755);
  }
  await fs.writeFile(join(root, "other"), "other fixture bytes");
  const { checkpoint } = await captureCheckpointTree({ root, gitdir, managedPaths: [] });
  const snapshotFiles = (await fs.readdir(gitdir, { recursive: true })).sort();
  const blob = await git.readBlob({ fs, gitdir, oid: checkpoint.ref, filepath: "dir/tool" });
  const other = await git.readBlob({ fs, gitdir, oid: checkpoint.ref, filepath: "other" });
  await fs.rm(root, { recursive: true });
  const manifest = await readCheckpointManifest({ root, gitdir, checkpoint });
  expect(manifest).toEqual([
    { kind: "directory", path: "dir", mode: modeAt(checkpoint.modes, "dir") },
    { kind: "directory", path: "dir/empty", mode: modeAt(checkpoint.modes, "dir/empty") },
    { kind: "file", path: "dir/tool", mode: modeAt(checkpoint.modes, "dir/tool"), oid: blob.oid },
    { kind: "file", path: "other", mode: modeAt(checkpoint.modes, "other"), oid: other.oid },
  ]);
  expect(JSON.stringify(manifest)).not.toContain("fixture bytes");
  expect(await readCheckpointManifest({ root, gitdir, checkpoint })).toEqual(manifest);
  expect((await fs.readdir(gitdir, { recursive: true })).sort()).toEqual(snapshotFiles);
  expect(await fs.readdir(box.base)).toEqual(["snapshot.git"]);
});

test("rejects inconsistent metadata, missing objects, and mismatched tree or blob content", async () => {
  await using box = await fixture();
  const { root, gitdir } = box;
  await fs.mkdir(join(root, "empty"));
  await fs.writeFile(join(root, "tool"), "fixture bytes");
  const { checkpoint } = await captureCheckpointTree({ root, gitdir, managedPaths: [] });
  const toolMode = modeAt(checkpoint.modes, "tool");
  const tool = await git.readBlob({ fs, gitdir, oid: checkpoint.ref, filepath: "tool" });
  const empty = await git.readTree({ fs, gitdir, oid: checkpoint.ref, filepath: "empty" });
  const objectPath = (oid: string) => join(gitdir, "objects", oid.slice(0, 2), oid.slice(2));
  const complain = (value = checkpoint) =>
    expect(readCheckpointManifest({ root, gitdir, checkpoint: value })).rejects.toThrow(
      "The checkpoint snapshot could not be read safely.",
    );
  await complain({ ...checkpoint, ref: checkpoint.ref.toUpperCase() });
  await complain({ ...checkpoint, modes: { tool: toolMode } });
  await complain({ ...checkpoint, modes: { ...checkpoint.modes, extra: 0o644 } });
  await complain({
    ...checkpoint,
    modes: { ...checkpoint.modes, tool: toolMode ^ 0o111 },
  });
  await complain({ ...checkpoint, emptyDirectories: [] });
  await complain({ ...checkpoint, emptyDirectories: ["empty", "empty"] });
  await complain({ ...checkpoint, emptyDirectories: ["empty", "tool"] });
  await complain({ ...checkpoint, ref: tool.oid });
  const duplicate: git.TreeObject[number] = {
    mode: toolMode & 0o111 ? "100755" : "100644",
    type: "blob",
    path: "tool",
    oid: tool.oid,
  };
  const duplicateRef = await git.writeTree({ fs, gitdir, tree: [duplicate, duplicate] });
  await complain({
    ref: duplicateRef,
    modes: { tool: toolMode },
    emptyDirectories: [],
    exportScope: { allowed: 0, excluded: 0, protected: 1 },
  });

  const other = await git.writeBlob({ fs, gitdir, blob: new TextEncoder().encode("different fixture") });
  const mismatched = await fs.readFile(objectPath(other));
  for (const oid of [checkpoint.ref, tool.oid, empty.oid]) {
    const path = objectPath(oid);
    const original = await fs.readFile(path);
    await fs.rm(path);
    await complain();
    expect(await Bun.file(path).exists()).toBe(false);
    await fs.writeFile(path, mismatched);
    await complain();
    expect(await fs.readFile(path)).toEqual(mismatched);
    await fs.writeFile(path, original);
    expect(await readCheckpointManifest({ root, gitdir, checkpoint })).toHaveLength(2);
  }
  await expect(
    readCheckpointManifest({ root, gitdir, checkpoint, signal: AbortSignal.abort() }),
  ).rejects.toThrow();
});

test.skipIf(process.platform === "win32")("will not follow a linked loose checkpoint object", async () => {
  await using box = await fixture();
  const { root, gitdir } = box;
  const { checkpoint } = await captureCheckpointTree({ root, gitdir, managedPaths: [] });
  const file = join(gitdir, "objects", checkpoint.ref.slice(0, 2), checkpoint.ref.slice(2));
  const outside = join(box.base, "outside-object");
  await fs.rename(file, outside);
  await fs.symlink(outside, file);
  await expect(readCheckpointManifest({ root, gitdir, checkpoint })).rejects.toThrow(
    "The checkpoint snapshot could not be read safely.",
  );
  await fs.unlink(file);
  await fs.link(outside, file);
  await expect(readCheckpointManifest({ root, gitdir, checkpoint })).rejects.toThrow(
    "The checkpoint snapshot could not be read safely.",
  );
});
