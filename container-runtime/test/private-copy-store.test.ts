import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { chmod, mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import {
  privateMountContainerSegment,
  privateMountsContainerDir,
  privateMountsEphemeralDir,
} from "@lando/paths";
import { appIdentityKey } from "@lando/sdk/schema";
import {
  type PrivateCopyFs,
  nodePrivateCopyFs,
  pruneContainerPrivateCopies,
  publishPrivateCopy,
} from "../src/private-copy-store.ts";

const wanted = { contents: new TextEncoder().encode("memory_limit = 1G\n"), mode: 0o444 };
const TEXT = "memory_limit = 1G\n";

const barrier = (parties: number) => {
  let arrived = 0;
  let release = () => {};
  const open = new Promise<void>((resolve) => {
    release = resolve;
  });
  return async () => {
    arrived += 1;
    if (arrived === parties) release();
    await open;
  };
};

const fixture = async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-private-copy-"));
  const dir = join(root, "service-dir");
  return {
    root,
    dir,
    async [Symbol.asyncDispose]() {
      await rm(root, { recursive: true, force: true });
    },
  };
};

/** Damage a published copy the way a user or tool could: writable, with other bytes. */
const damage = async (source: string, text = "tampered\n") => {
  await chmod(source, 0o644);
  await writeFile(source, text);
};

const hidden = async (source: string) =>
  (await readdir(dirname(source))).filter((name) => name.startsWith("."));

// A host filesystem that ignores chmod: every file reads back 0644.
const chmodIgnoringFs = (overrides: Partial<PrivateCopyFs> = {}): PrivateCopyFs => ({
  ...nodePrivateCopyFs,
  stat: async (path) => {
    const info = await stat(path);
    return { isFile: () => info.isFile(), mode: info.isFile() ? (info.mode & ~0o7777) | 0o644 : info.mode };
  },
  chmod: async () => {},
  ...overrides,
});

describe("private copy publication", () => {
  test("repairs a damaged copy by renaming a file over it, never removing its path", async () => {
    await using f = await fixture();
    const { source } = await publishPrivateCopy(f.dir, wanted);
    const directoryInode = (await stat(dirname(source))).ino;
    await damage(source);
    const missingAt: string[] = [];
    const checked =
      <A extends unknown[], R>(name: string, run: (...args: A) => Promise<R>) =>
      async (...args: A): Promise<R> => {
        if (!existsSync(source)) missingAt.push(`before ${name}`);
        const result = await run(...args);
        if (!existsSync(source)) missingAt.push(`after ${name}`);
        return result;
      };
    const fs: PrivateCopyFs = {
      stat: checked("stat", nodePrivateCopyFs.stat),
      readFile: checked("readFile", nodePrivateCopyFs.readFile),
      readdir: checked("readdir", nodePrivateCopyFs.readdir),
      writeSynced: checked("writeSynced", nodePrivateCopyFs.writeSynced),
      mkdir: checked("mkdir", nodePrivateCopyFs.mkdir),
      chmod: checked("chmod", nodePrivateCopyFs.chmod),
      rename: checked("rename", nodePrivateCopyFs.rename),
      rm: checked("rm", nodePrivateCopyFs.rm),
    };
    const repaired = await publishPrivateCopy(f.dir, wanted, fs);
    expect(repaired.source).toBe(source);
    expect(missingAt).toEqual([]);
    expect(await Bun.file(source).text()).toBe(TEXT);
    expect((await stat(source)).mode & 0o7777).toBe(0o444);
    expect((await stat(dirname(source))).ino).toBe(directoryInode);
    expect(await hidden(source)).toEqual([]);
  });

  test("two repairers that both see a damaged copy converge on the right bytes", async () => {
    await using f = await fixture();
    const { source } = await publishPrivateCopy(f.dir, wanted);
    await damage(source);
    const bothInspected = barrier(2);
    const fs: PrivateCopyFs = {
      ...nodePrivateCopyFs,
      readFile: async (path) => {
        const bytes = await nodePrivateCopyFs.readFile(path);
        if (path === source) await bothInspected();
        return bytes;
      },
    };
    const results = await Promise.all([
      publishPrivateCopy(f.dir, wanted, fs),
      publishPrivateCopy(f.dir, wanted, fs),
    ]);
    expect(results.map((result) => result.source)).toEqual([source, source]);
    expect(await Bun.file(source).text()).toBe(TEXT);
    expect((await stat(source)).mode & 0o7777).toBe(0o444);
    expect(await hidden(source)).toEqual([]);
  });

  test("two first publications race safely and converge on one copy without leftovers", async () => {
    await using f = await fixture();
    const bothStaged = barrier(2);
    const fs: PrivateCopyFs = {
      ...nodePrivateCopyFs,
      rename: async (from, to) => {
        await bothStaged();
        await nodePrivateCopyFs.rename(from, to);
      },
    };
    const [first, second] = await Promise.all([
      publishPrivateCopy(f.dir, wanted, fs),
      publishPrivateCopy(f.dir, wanted, fs),
    ]);
    expect(second.source).toBe(first.source);
    expect(await Bun.file(first.source).text()).toBe(TEXT);
    expect(await hidden(first.source)).toEqual([]);
  });

  test("accepts a copy whose mode the host cannot represent instead of repairing it on every start", async () => {
    await using f = await fixture();
    let renames = 0;
    const fs = chmodIgnoringFs({
      rename: async (from, to) => {
        renames += 1;
        await nodePrivateCopyFs.rename(from, to);
      },
    });
    const { source } = await publishPrivateCopy(f.dir, wanted, fs);
    renames = 0;
    await publishPrivateCopy(f.dir, wanted, fs);
    await publishPrivateCopy(f.dir, wanted, fs);
    expect(renames).toBe(0);
    expect(await Bun.file(source).text()).toBe(TEXT);
    expect(await hidden(source)).toEqual([]);
  });

  test("still repairs wrong bytes on a host that cannot represent the mode", async () => {
    await using f = await fixture();
    const fs = chmodIgnoringFs();
    const { source } = await publishPrivateCopy(f.dir, wanted, fs);
    await damage(source);
    await publishPrivateCopy(f.dir, wanted, fs);
    expect(await Bun.file(source).text()).toBe(TEXT);
  });

  test("a staging cleanup failure never fails an otherwise successful publication", async () => {
    await using f = await fixture();
    const fs = chmodIgnoringFs({
      rm: async () => {
        throw Object.assign(new Error("busy"), { code: "EBUSY" });
      },
    });
    await publishPrivateCopy(f.dir, wanted, fs);
    const result = await publishPrivateCopy(f.dir, wanted, fs);
    expect(await Bun.file(result.source).text()).toBe(TEXT);
  });

  test("a failed repair reports its own error, not the cleanup's, and leaves the path in place", async () => {
    await using f = await fixture();
    const { source } = await publishPrivateCopy(f.dir, wanted);
    await damage(source);
    const fs: PrivateCopyFs = {
      ...nodePrivateCopyFs,
      rename: async (from) => {
        throw Object.assign(new Error(`disk failed renaming ${from}`), { code: "EIO", path: from });
      },
      rm: async () => {
        throw Object.assign(new Error("busy"), { code: "EBUSY" });
      },
    };
    const outcome = await publishPrivateCopy(f.dir, wanted, fs).then(
      () => undefined,
      (cause: unknown) => cause,
    );
    expect(outcome).toMatchObject({ code: "EIO" });
    expect(String(outcome)).not.toContain(basename(source));
    expect(JSON.stringify(outcome)).not.toContain(basename(source));
    expect(existsSync(source)).toBe(true);
  });

  test("prunes superseded copies and stale staging entries while keeping active keys, best effort", async () => {
    await using f = await fixture();
    const first = await publishPrivateCopy(f.dir, wanted);
    const second = await publishPrivateCopy(f.dir, {
      contents: new TextEncoder().encode("memory_limit = 2G\n"),
      mode: 0o444,
    });
    await writeFile(join(f.dir, ".stale.12345678"), "partial");
    await pruneContainerPrivateCopies(f.dir, new Set([second.key]));
    expect(await readdir(f.dir)).toEqual([second.key]);
    expect(existsSync(first.source)).toBe(false);
    expect(existsSync(second.source)).toBe(true);
    // Pruning failure never throws.
    await expect(
      pruneContainerPrivateCopies(f.dir, new Set(), {
        readdir: async () => {
          throw Object.assign(new Error("denied"), { code: "EACCES" });
        },
        chmod: nodePrivateCopyFs.chmod,
        rm: nodePrivateCopyFs.rm,
      }),
    ).resolves.toBeUndefined();
  });

  test("layout separates case-variant services and bounds paths within Windows MAX_PATH", () => {
    const ownerKey = appIdentityKey("owner", "C:\\Users\\developer\\projects\\very-long-app-name");
    const lower = privateMountContainerSegment("web");
    const upper = privateMountContainerSegment("WEB");
    expect(lower.toLowerCase()).not.toBe(upper.toLowerCase());
    expect(privateMountContainerSegment("aux")).not.toBe("aux");
    const winDataRoot = "C:\\Users\\Administrator\\AppData\\Roaming\\lando";
    const serviceDir = privateMountsContainerDir(
      winDataRoot,
      ownerKey,
      "podman",
      "very-long-service-name-that-keeps-going-beyond-limit",
      "win32",
    );
    const maxStagingPath = `${serviceDir}\\.${"a".repeat(32)}-444.12345678`;
    expect(maxStagingPath.length).toBeLessThan(260);
    const ephemeralDir = privateMountsEphemeralDir(
      winDataRoot,
      ownerKey,
      "podman",
      "0123456789abcdef",
      "win32",
    );
    expect(`${ephemeralDir}\\${"a".repeat(32)}-444`.length).toBeLessThan(260);
  });
});
