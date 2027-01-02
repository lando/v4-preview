import { expect, spyOn, test } from "bun:test";
import type { BigIntStats } from "node:fs";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { walkPrivateAncestry } from "@lando/paths/private-write";
import { Effect } from "effect";
import { publishPrivateCopy } from "../src/atomic.ts";

const linux = test.skipIf(process.platform !== "linux");
const data = "private bytes\n";
const fixture = async (
  check: (input: Parameters<typeof publishPrivateCopy>[0], parent: string) => Promise<void>,
) => {
  const root = await fs.mkdtemp(join(tmpdir(), "lando-private-copy-"));
  try {
    const parent = join(root, "dest");
    await fs.mkdir(parent, { mode: 0o700 });
    const source = join(root, "stage");
    await fs.writeFile(source, data, { mode: 0o600 });
    await check(
      {
        output: join(parent, "fresh"),
        source,
        bytes: Buffer.byteLength(data),
        sha256: new Bun.CryptoHasher("sha256").update(data).digest("hex"),
        recheck: Effect.void,
      },
      parent,
    );
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
};

const observeAnonymous = (observe: (handle: fs.FileHandle) => Promise<void>) => {
  const open = fs.open;
  return spyOn(fs, "open").mockImplementation(async (...args: Parameters<typeof fs.open>) => {
    const handle = await open(...args);
    if (String(args[0]).startsWith("/proc/self/fd/") && args[2] === 0o600) await observe(handle);
    return handle;
  });
};

linux("publishes a fresh copy without replacing an existing file", async () => {
  await fixture(async (input) => {
    const { bytes, sha256 } = await Effect.runPromise(publishPrivateCopy(input));
    expect({ bytes, sha256 }).toEqual({ bytes: input.bytes, sha256: input.sha256 });
    expect(await fs.readFile(input.output, "utf8")).toBe(data);
    const installed = await fs.lstat(input.output, { bigint: true });
    expect(installed.nlink).toBe(1n);
    expect(installed.ino).not.toBe((await fs.lstat(input.source, { bigint: true })).ino);
    const refused = await Effect.runPromise(Effect.flip(publishPrivateCopy(input)));
    expect(refused).toMatchObject({ reason: "exists" });
    expect((await fs.lstat(input.output, { bigint: true })).ino).toBe(installed.ino);
  });
});

linux("links the anonymous inode and requires trusted origin on hosted Linux", async () => {
  await fixture(async (input, parent) => {
    const ancestry = await walkPrivateAncestry(parent, { user: process.getuid?.() ?? -1, lstat: fs.lstat });
    // Local containers can have a foreign-owned root. Hosted Linux must exercise the positive case.
    if (process.env.RUNNER_ENVIRONMENT === "github-hosted")
      expect(ancestry).toMatchObject({ status: "complete", path: parent });
    const directory = await fs.lstat(parent, { bigint: true });
    let anonymous: BigIntStats | undefined;
    const spy = observeAnonymous(async (handle) => {
      anonymous = await handle.stat({ bigint: true });
    });
    try {
      const { origin } = await Effect.runPromise(publishPrivateCopy(input));
      const installed = await fs.lstat(input.output, { bigint: true });
      expect(anonymous?.nlink).toBe(0n);
      expect(anonymous?.dev).toBe(installed.dev);
      expect(anonymous?.ino).toBe(installed.ino);
      expect(installed.nlink).toBe(1n);
      if (ancestry.status !== "complete") {
        expect(origin).toBeUndefined();
        return;
      }
      expect(origin).toEqual({
        output: input.output,
        parent: { dev: directory.dev, ino: directory.ino },
        dev: installed.dev,
        ino: installed.ino,
        ctimeNs: installed.ctimeNs,
        bytes: input.bytes,
        sha256: input.sha256,
      });
    } finally {
      spy.mockRestore();
    }
  });
});

linux("a shared grandparent permits an ordinary copy without creation evidence", async () => {
  await fixture(async (input, parent) => {
    const shared = join(parent, "shared");
    await fs.mkdir(shared);
    await fs.chmod(shared, 0o777);
    const dest = join(shared, "private");
    await fs.mkdir(dest, { mode: 0o700 });
    const output = join(dest, "file");
    const result = await Effect.runPromise(publishPrivateCopy({ ...input, output }));
    expect(result.origin).toBeUndefined();
    expect(await fs.readFile(output, "utf8")).toBe(data);
  });
});

linux("replacing a grandparent while keeping the original parent prevents publication", async () => {
  await fixture(async (input, parent) => {
    const original = join(parent, "ancestor");
    const moved = join(parent, "moved");
    const dest = join(original, "private");
    await fs.mkdir(dest, { recursive: true, mode: 0o700 });
    const recheck = Effect.promise(async () => {
      await fs.rename(original, moved);
      await fs.mkdir(original, { mode: 0o700 });
      await fs.rename(join(moved, "private"), dest);
    });
    const refusal = await Effect.runPromise(
      Effect.flip(publishPrivateCopy({ ...input, output: join(dest, "file"), recheck })),
    );
    expect(refusal).toMatchObject({ reason: "unsafe" });
    expect(await fs.readdir(dest)).toEqual([]);
  });
});

linux("a byte-identical replacement after link is never certified or removed", async () => {
  await fixture(async (input, parent) => {
    const saved = join(parent, "saved");
    const original = fs.lstat;
    let replaced = false;
    const spy = spyOn(fs, "lstat").mockImplementation((async (...args: Parameters<typeof fs.lstat>) => {
      const [path, options] = args;
      if (!replaced && String(path) === input.output) {
        await fs.rename(input.output, saved);
        await fs.writeFile(input.output, data, { flag: "wx", mode: 0o600 });
        replaced = true;
      }
      return original(path, options);
    }) as typeof fs.lstat);
    try {
      const failure = await Effect.runPromise(Effect.flip(publishPrivateCopy(input)));
      expect(failure).toMatchObject({
        reason: "unverified",
        remediation: expect.stringContaining("Inspect the destination before retrying"),
      });
    } finally {
      spy.mockRestore();
    }
    expect(replaced).toBe(true);
    expect(await fs.readFile(saved, "utf8")).toBe(data);
    expect(await fs.readFile(input.output, "utf8")).toBe(data);
    expect((await fs.stat(saved)).ino).not.toBe((await fs.stat(input.output)).ino);
  });
});

test.skipIf(process.platform === "linux")(
  "unsupported hosts refuse before recheck or publication",
  async () => {
    await fixture(async (input, parent) => {
      const error = await Effect.runPromise(
        Effect.flip(publishPrivateCopy({ ...input, recheck: Effect.die("unexpected recheck") })),
      );
      expect(error).toMatchObject({ reason: "unsafe" });
      expect(await fs.readdir(parent)).toEqual([]);
    });
  },
);

linux("a failed staging sync leaves no linked destination", async () => {
  await fixture(async (input, parent) => {
    let failed = false;
    const spy = observeAnonymous(async (handle) => {
      handle.sync = async () => {
        failed = true;
        throw new Error("injected sync failure");
      };
    });
    try {
      const failure = await Effect.runPromise(Effect.flip(publishPrivateCopy(input)));
      expect(failure).toMatchObject({ reason: "unsafe" });
    } finally {
      spy.mockRestore();
    }
    expect(failed).toBe(true);
    expect(await fs.readdir(parent)).toEqual([]);
  });
});
