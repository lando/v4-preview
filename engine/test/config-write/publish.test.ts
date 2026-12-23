import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmod, lstat, mkdtemp, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { publishIfUnchanged, readConfigSnapshotBytes } from "../../src/config-write/publish.ts";

let dir = "";
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "lando-publish-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const publish = (file: string, content: string, snapshot: Uint8Array | undefined) =>
  Effect.runPromise(
    publishIfUnchanged({
      file,
      content,
      snapshot,
      stale: () => "stale" as const,
      writeFailure: () => "write-failed" as const,
    }).pipe(
      Effect.as("published" as const),
      Effect.catch((failure) => Effect.succeed(failure)),
    ),
  );

test("publishes over the bytes it read", async () => {
  const file = join(dir, "config.yml");
  await writeFile(file, "a: 1\n");
  const snapshot = await readConfigSnapshotBytes(file);
  expect(await publish(file, "a: 2\n", snapshot)).toBe("published");
  expect(await Bun.file(file).text()).toBe("a: 2\n");
});

test.skipIf(process.platform === "win32").each([
  ["0600", 0o600],
  ["0664", 0o664],
] as const)("keeps the replaced file's %s permissions", async (_label, mode) => {
  const file = join(dir, "config.yml");
  await writeFile(file, "a: 1\n");
  const snapshot = await readConfigSnapshotBytes(file);
  await chmod(file, mode);
  expect(await publish(file, "a: 2\n", snapshot)).toBe("published");
  expect((await stat(file)).mode & 0o777).toBe(mode);
});

test("creates a file that was absent when it was read", async () => {
  const file = join(dir, "config.yml");
  const snapshot = await readConfigSnapshotBytes(file);
  expect(snapshot).toBeUndefined();
  expect(await publish(file, "a: 1\n", snapshot)).toBe("published");
  expect(await Bun.file(file).text()).toBe("a: 1\n");
});

test.each([
  ["changed", "a: 1\n", "a: 1\nb: 2\n"],
  ["removed", "a: 1\n", undefined],
  ["created", undefined, "b: 2\n"],
] as const)("refuses a target %s after it was read and leaves no stage", async (_label, before, after) => {
  const file = join(dir, "config.yml");
  if (before !== undefined) await writeFile(file, before);
  const snapshot = await readConfigSnapshotBytes(file);
  if (after === undefined) await rm(file);
  else await writeFile(file, after);
  expect(await publish(file, "a: 3\n", snapshot)).toBe("stale");
  expect(await readConfigSnapshotBytes(file)).toEqual(after === undefined ? undefined : Buffer.from(after));
  expect((await readdir(dir)).filter((name) => name.includes(".tmp-"))).toEqual([]);
});

test("refuses to create over a dangling symlink that occupies the name", async () => {
  const file = join(dir, "config.yml");
  await symlink(join(dir, "missing.yml"), file);
  const snapshot = await readConfigSnapshotBytes(file);
  expect(snapshot).toBeUndefined();
  expect(await publish(file, "a: 1\n", snapshot)).toBe("stale");
  expect((await lstat(file)).isSymbolicLink()).toBe(true);
});

test("refuses when a dangling symlink's target appears after the read", async () => {
  const file = join(dir, "config.yml");
  const target = join(dir, "target.yml");
  await symlink(target, file);
  const snapshot = await readConfigSnapshotBytes(file);
  await writeFile(target, "b: 2\n");
  expect(await publish(file, "a: 1\n", snapshot)).toBe("stale");
  expect(await Bun.file(target).text()).toBe("b: 2\n");
  expect((await lstat(file)).isSymbolicLink()).toBe(true);
});

test("concurrent publications from one snapshot let exactly one land", async () => {
  const file = join(dir, "config.yml");
  await writeFile(file, "a: 1\n");
  const snapshot = await readConfigSnapshotBytes(file);
  const outcomes = await Promise.all(
    ["a: 2\n", "a: 3\n", "a: 4\n"].map((next) => publish(file, next, snapshot)),
  );
  expect(outcomes.filter((outcome) => outcome === "published")).toHaveLength(1);
  expect(outcomes.filter((outcome) => outcome === "stale")).toHaveLength(2);
});
