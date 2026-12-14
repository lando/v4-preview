import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, normalize } from "node:path";
import { Effect } from "effect";
import * as git from "isomorphic-git";
import { checkoutGit } from "../src/git-checkout.ts";

const FILE_COUNT = 70;
const createFixture = async (root: string, paths: string[], executable: readonly string[] = []) => {
  const work = join(root, "work");
  await fs.mkdir(work);
  const client = { promises: fs };
  await git.init({ fs: client, dir: work, defaultBranch: "main" });
  for (const filepath of paths) {
    await fs.mkdir(dirname(join(work, filepath)), { recursive: true });
    await fs.writeFile(join(work, filepath), filepath);
    if (executable.includes(filepath)) await fs.chmod(join(work, filepath), 0o755);
  }
  await git.add({ fs: client, dir: work, filepath: "." });
  const commit = await git.commit({
    fs: client,
    dir: work,
    message: "checkout fixture",
    author: { name: "Fixture", email: "fixture@example.test" },
  });
  return { work, commit };
};

const copyMetadata = async (work: string, dest: string) => {
  await fs.cp(join(work, ".git"), join(dest, ".git"), { recursive: true });
  // A freshly fetched repository has objects and refs but no checkout index.
  await fs.rm(join(dest, ".git", "index"));
};

test.skipIf(process.platform === "win32")(
  "batched checkout preserves Git executable modes on inert text files",
  async () => {
    const root = await fs.mkdtemp(join(tmpdir(), "lando-checkout-modes-"));
    try {
      const files = ["normal.txt", "executable.txt"];
      const { work, commit } = await createFixture(root, files, ["executable.txt"]);
      const { tree } = await git.readTree({ fs: { promises: fs }, dir: work, oid: commit });
      expect(tree.map(({ path, mode }) => ({ path, mode }))).toEqual([
        { path: "executable.txt", mode: "100755" },
        { path: "normal.txt", mode: "100644" },
      ]);
      const dest = join(root, "dest");
      await fs.mkdir(dest);
      await copyMetadata(work, dest);
      await checkoutGit(dest, commit);
      for (const filepath of files) expect(await fs.readFile(join(dest, filepath), "utf8")).toBe(filepath);
      expect((await fs.stat(join(dest, "normal.txt"))).mode & 0o111).toBe(0);
      expect((await fs.stat(join(dest, "executable.txt"))).mode & 0o100).toBe(0o100);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  },
);

const wait = <A>(promise: Promise<A>) =>
  Effect.runPromise(Effect.promise(() => promise).pipe(Effect.timeout("5 seconds")));

test("aborting a local checkout drains its active batch and stops later batches", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "lando-checkout-batches-"));
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const controller = new AbortController();
  const files = Array.from({ length: FILE_COUNT }, (_, i) => `file-${i}.txt`);
  try {
    const { commit, work } = await createFixture(root, files);
    let started = 0;
    let completed = 0;
    const dest = join(root, "dest");
    await fs.mkdir(dest);
    await copyMetadata(work, dest);
    const running = checkoutGit(dest, commit, {
      signal: controller.signal,
      filesystem: {
        ...fs,
        writeFile: async (...args: Parameters<typeof fs.writeFile>) => {
          if (!String(args[0]).endsWith(".txt")) return fs.writeFile(...args);
          started += 1;
          const first = started === 1;
          try {
            await fs.writeFile(...args);
            if (first) {
              entered.resolve();
              await release.promise;
            }
          } finally {
            completed += 1;
          }
        },
      },
    }).catch((error: unknown) => error);
    try {
      await wait(entered.promise);
      controller.abort();
    } finally {
      release.resolve();
      await wait(running);
    }
    expect(await running).toBe(controller.signal.reason);
    expect(started).toBeLessThan(FILE_COUNT);
    expect(completed).toBe(started);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}, 15_000);

test("cancelled checkout waits for a concurrent directory mutation before returning", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "lando-checkout-dirs-"));
  const release = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const controller = new AbortController();
  try {
    const files = ["first/a.txt", "second/b.txt"];
    const { work, commit } = await createFixture(root, files);
    const dest = join(root, "dest");
    await fs.mkdir(dest);
    await copyMetadata(work, dest);
    let completed = false;
    let settled = false;
    let reached = 0;
    const running = checkoutGit(dest, commit, {
      signal: controller.signal,
      filesystem: {
        ...fs,
        mkdir: async (filepath) => {
          const path = normalize(filepath);
          if (path !== join(dest, "first") && path !== join(dest, "second")) return fs.mkdir(filepath);
          reached += 1;
          if (reached === 1) {
            await release.promise;
            const result = await fs.mkdir(filepath);
            completed = true;
            return result;
          }
          const result = await fs.mkdir(filepath);
          controller.abort();
          entered.resolve();
          return result;
        },
      },
    }).then(
      () => {
        settled = true;
        return undefined;
      },
      (error: unknown) => {
        settled = true;
        return error;
      },
    );
    try {
      await wait(entered.promise);
      // Give the progress callback and its outer promise a turn while the sibling mkdir is blocked.
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(settled).toBe(false);
      expect(completed).toBe(false);
    } finally {
      release.resolve();
      await wait(running);
    }
    expect(await wait(running)).toBe(controller.signal.reason);
    expect(completed).toBe(true);
    for (const filepath of files)
      await expect(fs.access(join(dest, filepath))).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    release.resolve();
    await fs.rm(root, { recursive: true, force: true });
  }
}, 15_000);
