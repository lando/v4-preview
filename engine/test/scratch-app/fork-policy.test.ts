import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { admitScratchForkPolicy } from "../../src/scratch-app/fork-policy.ts";

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "lando-fork-ignore-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

test.each([
  { name: "a file over 64 KiB", input: "#".repeat(64 * 1024 + 1), line: undefined },
  { name: "a 257th physical line", input: "\n".repeat(257), line: 257 },
  { name: "a 513-byte comment", input: `#${"a".repeat(512)}\r\n`, line: 1 },
  { name: "a 129th rule", input: "cache\n".repeat(129), line: 129 },
  { name: "invalid UTF-8 in a comment", input: new Uint8Array([10, 35, 0xc3, 0x28]), line: 2 },
  { name: "a bare carriage return", input: "foo\r", line: 1 },
])("refuses $name at its file coordinates", async ({ input, line }) => {
  const file = join(root, ".lando", "fork-ignore");
  await Bun.write(file, input);
  const cause = await Effect.runPromise(Effect.flip(admitScratchForkPolicy(root)));
  expect(cause).toMatchObject({ operation: "acquire", cause: { file, line } });
});

test("keeps literal spaces, hash characters and line positions at the byte and rule bounds", async () => {
  const file = join(root, ".lando", "fork-ignore");
  const pattern = ` dir # ${"a".repeat(504)} `;
  const input = ["# heading", "", "  ", pattern, ...Array.from({ length: 127 }, () => "cache")].join("\r\n");
  await Bun.write(file, `\ufeff${input}\r\n`);
  const policy = await Effect.runPromise(admitScratchForkPolicy(root));
  expect(policy.rules).toHaveLength(128);
  expect(policy.rules.at(0)).toEqual({ pattern, origin: { kind: "file", file, line: 4 } });
  expect(policy.rules.at(-1)).toEqual({ pattern: "cache", origin: { kind: "file", file, line: 131 } });
});

test("accepts a file of exactly 64 KiB", async () => {
  const input = `${"#".padEnd(511, "a")}\n`.repeat(128);
  await Bun.write(join(root, ".lando", "fork-ignore"), input);
  expect((await Effect.runPromise(admitScratchForkPolicy(root))).rules).toEqual([]);
});

test.skipIf(process.platform === "win32").each(["directory", "file"] as const)(
  "refuses a symlinked policy %s",
  async (component) => {
    await Bun.write(join(root, "elsewhere", "fork-ignore"), "cache");
    const dir = join(root, ".lando");
    const file = join(dir, "fork-ignore");
    if (component === "directory") {
      await symlink(join(root, "elsewhere"), dir, "dir");
    } else {
      await mkdir(dir);
      await symlink(join(root, "elsewhere", "fork-ignore"), file, "file");
    }
    const cause = await Effect.runPromise(Effect.flip(admitScratchForkPolicy(root)));
    expect(cause).toMatchObject({ operation: "acquire", cause: { file } });
  },
);

test("refuses a directory in place of the policy file", async () => {
  const file = join(root, ".lando", "fork-ignore");
  await mkdir(file, { recursive: true });
  const cause = await Effect.runPromise(Effect.flip(admitScratchForkPolicy(root)));
  expect(cause).toMatchObject({ operation: "acquire", cause: { file } });
});

test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "refuses an unreadable policy file",
  async () => {
    const file = join(root, ".lando", "fork-ignore");
    await Bun.write(file, "cache");
    await chmod(file, 0);
    const cause = await Effect.runPromise(Effect.flip(admitScratchForkPolicy(root)));
    expect(cause).toMatchObject({ operation: "acquire", cause: { file } });
  },
);
