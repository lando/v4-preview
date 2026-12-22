import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { PortablePath } from "@lando/sdk/schema";
import { makeExecutableAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { Effect, Result } from "effect";
import { type PrivateCopyFs, nodePrivateCopyFs, publishPrivateCopy } from "../src/private-copy-store.ts";
import { preparePrivateFileMounts } from "../src/private-file-mounts.ts";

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
  return {
    root,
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
  test("preparing private mounts refuses an unsafe sweep lock; a plan without them needs no lock", async () => {
    await using f = await fixture();
    await mkdir(join(f.root, "file-mode-mounts.lck"));
    const ctx = { providerId: "lando", remediation: "Retry.", env: {} };
    const service = makeServicePlanFixture({
      mounts: [
        {
          type: "inline",
          target: PortablePath.make("/etc/app.conf"),
          content: TEXT,
          mode: 0o444,
          readOnly: true,
        },
      ],
    });
    const plan = makeExecutableAppPlanFixture({ services: { [service.name]: service } });
    const failure = await Effect.runPromise(Effect.result(preparePrivateFileMounts(plan, ctx, f.root)));
    expect(Result.isFailure(failure)).toBe(true);
    if (Result.isFailure(failure)) {
      expect(failure.failure._tag).toBe("ServiceStartError");
      expect(failure.failure.remediation).not.toBe("");
    }
    expect(await readdir(f.root)).toEqual(["file-mode-mounts.lck"]);
    const plain = { ...plan, services: { [service.name]: { ...service, mounts: [] } } };
    expect(await Effect.runPromise(preparePrivateFileMounts(plain, ctx, f.root))).toBe(plain);
  });
  test("repairs a damaged copy by renaming a file over it, never removing its path", async () => {
    // Given
    await using f = await fixture();
    const { source } = await publishPrivateCopy(f.root, wanted);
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
      writeSynced: checked("writeSynced", nodePrivateCopyFs.writeSynced),
      mkdir: checked("mkdir", nodePrivateCopyFs.mkdir),
      chmod: checked("chmod", nodePrivateCopyFs.chmod),
      rename: checked("rename", nodePrivateCopyFs.rename),
      rm: checked("rm", nodePrivateCopyFs.rm),
      utimes: checked("utimes", nodePrivateCopyFs.utimes),
    };
    // When
    const repaired = await publishPrivateCopy(f.root, wanted, fs);
    // Then
    expect(repaired.source).toBe(source);
    expect(missingAt).toEqual([]);
    expect(await Bun.file(source).text()).toBe(TEXT);
    expect((await stat(source)).mode & 0o7777).toBe(0o444);
    expect((await stat(dirname(source))).ino).toBe(directoryInode);
    expect(await hidden(source)).toEqual([]);
  });

  test("two repairers that both see a damaged copy converge on the right bytes", async () => {
    // Given
    await using f = await fixture();
    const { source } = await publishPrivateCopy(f.root, wanted);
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
    // When
    const results = await Promise.all([
      publishPrivateCopy(f.root, wanted, fs),
      publishPrivateCopy(f.root, wanted, fs),
    ]);
    // Then
    expect(results.map((result) => result.source)).toEqual([source, source]);
    expect(await Bun.file(source).text()).toBe(TEXT);
    expect((await stat(source)).mode & 0o7777).toBe(0o444);
    expect(await hidden(source)).toEqual([]);
  });

  test("two first publications race safely and the loser adopts the winner's copy", async () => {
    // Given: both see no published copy before either renames its staged directory.
    await using f = await fixture();
    const bothStaged = barrier(2);
    const fs: PrivateCopyFs = {
      ...nodePrivateCopyFs,
      rename: async (from, to) => {
        await bothStaged();
        await nodePrivateCopyFs.rename(from, to);
      },
    };
    // When
    const [first, second] = await Promise.all([
      publishPrivateCopy(f.root, wanted, fs),
      publishPrivateCopy(f.root, wanted, fs),
    ]);
    // Then
    expect(second.source).toBe(first.source);
    expect(await Bun.file(first.source).text()).toBe(TEXT);
    expect((await readdir(join(f.root, "file-mode-mounts"))).filter((name) => name.startsWith("."))).toEqual(
      [],
    );
  });

  test("accepts a copy whose mode the host cannot represent instead of repairing it on every start", async () => {
    // Given
    await using f = await fixture();
    let renames = 0;
    const fs = chmodIgnoringFs({
      rename: async (from, to) => {
        renames += 1;
        await nodePrivateCopyFs.rename(from, to);
      },
    });
    const { source } = await publishPrivateCopy(f.root, wanted, fs);
    renames = 0;
    // When
    await publishPrivateCopy(f.root, wanted, fs);
    await publishPrivateCopy(f.root, wanted, fs);
    // Then
    expect(renames).toBe(0);
    expect(await Bun.file(source).text()).toBe(TEXT);
    expect(await hidden(source)).toEqual([]);
  });

  test("still repairs wrong bytes on a host that cannot represent the mode", async () => {
    // Given
    await using f = await fixture();
    const fs = chmodIgnoringFs();
    const { source } = await publishPrivateCopy(f.root, wanted, fs);
    await damage(source);
    // When
    await publishPrivateCopy(f.root, wanted, fs);
    // Then
    expect(await Bun.file(source).text()).toBe(TEXT);
  });

  test("a staging cleanup failure never fails an otherwise successful publication", async () => {
    // Given
    await using f = await fixture();
    const fs = chmodIgnoringFs({
      rm: async () => {
        throw Object.assign(new Error("busy"), { code: "EBUSY" });
      },
    });
    await publishPrivateCopy(f.root, wanted, fs);
    // When
    const result = await publishPrivateCopy(f.root, wanted, fs);
    // Then
    expect(await Bun.file(result.source).text()).toBe(TEXT);
  });

  test("republishing stamps the copy directory so a sweep can tell it was just claimed", async () => {
    await using f = await fixture();
    const { source } = await publishPrivateCopy(f.root, wanted);
    const directory = dirname(source);
    const old = new Date(Date.now() - 86_400_000);
    await utimes(directory, old, old);
    await publishPrivateCopy(f.root, wanted);
    expect((await stat(directory)).mtimeMs).toBeGreaterThan(Date.now() - 60_000);
    const fs: PrivateCopyFs = {
      ...nodePrivateCopyFs,
      utimes: async () => {
        throw Object.assign(new Error("no stamp"), { code: "EPERM" });
      },
    };
    await expect(publishPrivateCopy(f.root, wanted, fs)).rejects.toMatchObject({ code: "EPERM" });
    expect(await Bun.file(source).text()).toBe(TEXT);
  });

  test("a failed repair reports its own error, not the cleanup's, and leaves the path in place", async () => {
    // Given
    await using f = await fixture();
    const { source } = await publishPrivateCopy(f.root, wanted);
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
    // When
    const outcome = await publishPrivateCopy(f.root, wanted, fs).then(
      () => undefined,
      (cause: unknown) => cause,
    );
    // Then
    expect(outcome).toMatchObject({ code: "EIO" });
    expect(String(outcome)).not.toContain(basename(source));
    expect(JSON.stringify(outcome)).not.toContain(basename(source));
    expect(existsSync(source)).toBe(true);
  });
});
