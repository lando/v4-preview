import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigError } from "@lando/sdk/errors";
import { Effect } from "effect";
import { configStore, mutateConfig } from "../../src/config-write/mutation.ts";

const platform = process.platform;
const original = "a: 1\r\n# preserve me\r\n";
let dir = "";
let file = "";

beforeEach(async () => {
  dir = await fs.mkdtemp(join(tmpdir(), "lando-replace-"));
  file = join(dir, "config.yml");
  await fs.writeFile(file, original);
});

afterEach(async () => {
  Object.defineProperty(process, "platform", { value: platform });
  await fs.rm(dir, { recursive: true, force: true });
});

const save = () => {
  const store = configStore({
    file,
    label: "global config",
    command: "lando config",
    commandId: "meta:config",
    ready: Effect.void,
    readFailure: () => "read failed",
    writeFailure: () => "write failed",
    recoveryDir: Effect.succeed(dir),
  }).lockedBy((body) => body);
  return Effect.runPromise(
    mutateConfig(store, { verb: "set", dryRun: false }, (attempt) =>
      attempt.writeText(file, attempt.text.replace("a: 1", "a: 2")),
    ).pipe(Effect.catch((error) => Effect.succeed(error))),
  );
};

const denied = (code: string, syscall = "rename") =>
  Object.assign(new Error("private marker"), { code, syscall });

const replace = async (
  first: () => Promise<never>,
  options: { persistent?: boolean; platform?: NodeJS.Platform } = {},
) => {
  Object.defineProperty(process, "platform", { value: options.platform ?? "win32" });
  const rename = spyOn(fs, "rename");
  if (options.persistent) rename.mockImplementation(first);
  else rename.mockImplementationOnce(first);
  try {
    const result = await save();
    expect((await fs.readdir(dir)).filter((name) => name.includes(".tmp-"))).toEqual([]);
    return { result, calls: rename.mock.calls.length, content: await fs.readFile(file, "utf8") };
  } finally {
    rename.mockRestore();
  }
};

test.each(["EPERM", "EBUSY"])("Windows retries a transient %s replacing a config", async (code) => {
  const saved = await replace(async () => {
    expect(await fs.readFile(file, "utf8")).toBe(original);
    throw denied(code);
  });
  expect(saved).toEqual({ result: undefined, calls: 2, content: original.replace("a: 1", "a: 2") });
});

test("persistent Windows denial keeps the original bytes and reports both possible causes", async () => {
  const cause = denied("EPERM");
  const { result, calls, content } = await replace(
    async () => {
      throw cause;
    },
    { persistent: true },
  );
  expect(calls).toBe(5);
  expect(content).toBe(original);
  expect(result).toBeInstanceOf(ConfigError);
  if (!(result instanceof ConfigError)) throw result;
  expect(result.path).toBe(file);
  expect(result.cause).toBe(cause);
  expect(result.message).toContain("may have it open");
  expect(result.remediation).toContain("Close programs");
  expect(result.remediation).toContain("permissions");
  expect(result.message + result.remediation).not.toContain("private marker");
});

test("a change during contention restarts the mutation against the external edit", async () => {
  const saved = await replace(async () => {
    await fs.writeFile(file, `${original}external: true\r\n`);
    throw denied("EPERM");
  });
  expect(saved).toEqual({
    result: undefined,
    calls: 2,
    content: "a: 2\r\n# preserve me\r\nexternal: true\r\n",
  });
});

test.each([
  ["linux", "EPERM", "rename"],
  ["win32", "EPERM", "open"],
  ["win32", "EACCES", "rename"],
  ["win32", "ENOSPC", "rename"],
] as const)("%s %s from %s stays a single ordinary failure", async (platform, code, syscall) => {
  const saved = await replace(
    async () => {
      throw denied(code, syscall);
    },
    { platform },
  );
  expect(saved).toEqual({ result: "write failed", calls: 1, content: original });
});

test("a symlink swapped in during contention is refused even with identical bytes", async () => {
  const target = join(dir, "other.yml");
  const saved = await replace(async () => {
    await fs.writeFile(target, original);
    await fs.unlink(file);
    await fs.symlink(target, file);
    throw denied("EPERM");
  });
  expect(saved.calls).toBe(1);
  expect(saved.result).toMatchObject({ _tag: "NotImplementedError" });
  expect((await fs.lstat(file)).isSymbolicLink()).toBe(true);
  expect(saved.content).toBe(original);
});

test("a Windows create without hard links never enters replacement retries", async () => {
  await fs.unlink(file);
  Object.defineProperty(process, "platform", { value: "win32" });
  const link = spyOn(fs, "link").mockRejectedValue(denied("EPERM", "link"));
  const rename = spyOn(fs, "rename").mockRejectedValue(denied("EPERM"));
  try {
    expect(await save()).toBe("write failed");
    expect(rename).toHaveBeenCalledTimes(1);
    expect(await fs.readdir(dir)).toEqual([]);
  } finally {
    link.mockRestore();
    rename.mockRestore();
  }
});
