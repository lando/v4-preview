import { expect, test } from "bun:test";
import {
  link,
  lstat,
  mkdir,
  mkdtemp,
  realpath,
  rename,
  rm,
  symlink,
  truncate,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Result } from "effect";
import { evaluateContextExpression } from "../src/contexts/evaluate.ts";
import { captureHashFiles, hashIdentity } from "../src/contexts/hash-capture.ts";
import { admitHashCatalogue } from "../src/contexts/hash-files.ts";

const source = { file: ".github/workflows/test.yml", line: 12 };
const digest = (text: string) => new Bun.CryptoHasher("sha256").update(text).digest("hex");
const catalogue = {
  authorization: "explicit" as const,
  canonicalRoot: "/captured/repository",
  caseSensitive: true,
  files: [
    { path: "z.txt", sha256: digest("z"), size: 1, identity: "inode-z" },
    { path: "src/a.ts", sha256: digest("a"), size: 1, identity: "inode-a" },
    { path: "src/private/a.ts", sha256: digest("private"), size: 7, identity: "inode-private" },
  ],
} as const;
test("hash catalogue uses sorted per-file binary digests, exclusions and empty match", async () => {
  const resolver = await Effect.runPromise(admitHashCatalogue(catalogue, source));
  const expected = new Bun.CryptoHasher("sha256").update(Buffer.from(digest("a"), "hex")).digest("hex");
  expect(resolver.resolve(["src/**/*.ts", "!src/private/**"])).toBe(expected);
  expect(resolver.resolve(["missing/**"])).toBe("");
  expect(resolver.resolve(["src/**/*.ts", "src/**/*.ts", "!src/private/**"])).toBe(expected);
});
test("catalogue rejects unsafe paths, duplicate identities, invalid digests and quotas", async () => {
  for (const file of [
    { ...catalogue.files[0], path: "../outside" },
    { ...catalogue.files[0], path: "/absolute" },
    { ...catalogue.files[0], path: "C:/outside" },
    { ...catalogue.files[0], sha256: "fake" },
    { ...catalogue.files[0], size: 100_000_000 },
  ]) {
    const result = await Effect.runPromise(
      Effect.result(admitHashCatalogue({ ...catalogue, files: [file] }, source)),
    );
    expect(Result.isFailure(result)).toBe(true);
  }
  const dup = await Effect.runPromise(
    Effect.result(
      admitHashCatalogue({ ...catalogue, files: [catalogue.files[0], catalogue.files[0]] }, source),
    ),
  );
  expect(Result.isFailure(dup)).toBe(true);
});
test("absolute, traversal and unsupported hash patterns fail before digest", async () => {
  const resolver = await Effect.runPromise(admitHashCatalogue(catalogue, source));
  for (const pattern of ["/src/*.ts", "../*", "C:/*.ts", "\\\\host\\file", "[a-z]", "src?.ts"])
    expect(() => resolver.resolve([pattern])).toThrow();
  expect(resolver.ioCapture).toBe("gated");
  expect(JSON.stringify(resolver)).not.toContain("captured");
});

test("hash catalogue freezes admitted facts and supports explicit case policy", async () => {
  const file = { path: "SRC/A.TS", sha256: digest("a"), size: 1, identity: "inode-a" };
  const input = { ...catalogue, caseSensitive: false, files: [file] };
  const resolver = await Effect.runPromise(admitHashCatalogue(input, source));
  const before = resolver.resolve(["src/**/*.ts"]);
  input.caseSensitive = true;
  file.path = "changed.ts";
  file.sha256 = digest("changed");
  expect(resolver.resolve(["src/**/*.ts"])).toBe(before);
  expect(before).not.toBe("");
});

test("catalogue rejects two paths claiming the same identity", async () => {
  const result = await Effect.runPromise(
    Effect.result(
      admitHashCatalogue(
        { ...catalogue, files: [catalogue.files[0], { ...catalogue.files[0], path: "other.txt" }] },
        source,
      ),
    ),
  );
  expect(result).toMatchObject({ _tag: "Failure", failure: { code: "event-invalid", source } });
});

const captureFixture = async () => {
  const sandbox = await realpath(await mkdtemp(join(tmpdir(), "actions-hash-")));
  const root = join(sandbox, "workspace");
  const cleanup = () => rm(sandbox, { recursive: true, force: true });
  try {
    await mkdir(join(root, "src"), { recursive: true });
    const file = join(root, "src", "input.bin");
    await writeFile(file, new Uint8Array([0, 255, 1]));
    await writeFile(join(root, "ignored.txt"), "ignored");
    const identity = async (path: string) => hashIdentity(await lstat(path, { bigint: true }));
    const grant = {
      authorization: "explicit" as const,
      canonicalRoot: root,
      rootIdentity: await identity(root),
      caseSensitive: true,
      files: [{ path: "src/input.bin", identity: await identity(file) }],
    };
    return { sandbox, root, file, grant, identity, cleanup };
  } catch (error) {
    await cleanup();
    throw error;
  }
};
test.skipIf(process.platform !== "linux")(
  "captures only explicitly authorized binary files before expression evaluation",
  async () => {
    const { file, grant, cleanup } = await captureFixture();
    try {
      const resolver = await Effect.runPromise(captureHashFiles(grant, source));
      expect(resolver.ioCapture).toBe("captured");
      await writeFile(file, "changed");
      const expected = new Bun.CryptoHasher("sha256")
        .update(new Bun.CryptoHasher("sha256").update(new Uint8Array([0, 255, 1])).digest())
        .digest("hex");
      expect(resolver.resolve(["**"])).toBe(expected);
      expect(resolver.resolve(["ignored.txt"])).toBe("");
      const evaluate = (pattern: string) =>
        evaluateContextExpression(
          `hashFiles('${pattern}')`,
          "step.run",
          {},
          source,
          undefined,
          resolver.function,
        );
      const result = await Effect.runPromise(evaluate("**/*.bin"));
      expect(result.kind === "known" && result.value.coerceString()).toBe(expected);
      const failure = await Effect.runPromise(Effect.result(evaluate("../outside")));
      expect(failure).toMatchObject({ _tag: "Failure", failure: { code: "expression-evaluation", source } });
      expect(JSON.stringify(failure)).not.toContain("outside");
      expect(JSON.stringify(resolver)).toBe('{"ioCapture":"captured"}');
    } finally {
      await cleanup();
    }
  },
);
test.skipIf(process.platform !== "linux")(
  "refuses traversal, links and stale file or root identities with safe locations",
  async () => {
    const { root, sandbox, file, grant, identity, cleanup } = await captureFixture();
    try {
      const refuse = async (input: typeof grant) => {
        const result = await Effect.runPromise(Effect.result(captureHashFiles(input, source)));
        expect(result).toMatchObject({ _tag: "Failure", failure: { code: "event-invalid", source } });
        expect(JSON.stringify(result)).not.toContain(sandbox);
      };
      const outside = join(sandbox, "outside");
      await writeFile(outside, "outside");
      await refuse({ ...grant, files: [{ path: "../outside", identity: await identity(outside) }] });
      await truncate(file, 64 * 1024 * 1024 + 1);
      const tooLarge = await Effect.runPromise(
        Effect.result(
          captureHashFiles(
            { ...grant, files: [{ path: "src/input.bin", identity: await identity(file) }] },
            source,
          ),
        ),
      );
      expect(tooLarge).toMatchObject({ _tag: "Failure", failure: { code: "event-limit", source } });
      await rename(file, join(sandbox, "old"));
      await writeFile(file, "replacement");
      await refuse(grant);
      await rm(file);
      await symlink(outside, file);
      await refuse({ ...grant, files: [{ path: "src/input.bin", identity: await identity(outside) }] });
      await rm(file);
      await link(outside, file);
      await refuse({ ...grant, files: [{ path: "src/input.bin", identity: await identity(file) }] });
      await rename(join(root, "src"), join(sandbox, "moved"));
      await symlink(sandbox, join(root, "src"));
      await refuse({
        ...grant,
        rootIdentity: await identity(root),
        files: [{ path: "src/old", identity: await identity(join(sandbox, "old")) }],
      });
      await rename(root, join(sandbox, "original"));
      await mkdir(root);
      await refuse({ ...grant, files: [] });
    } finally {
      await cleanup();
    }
  },
);
test("a globstar skips whole directories without matching a basename suffix", async () => {
  const resolver = await Effect.runPromise(admitHashCatalogue(catalogue, source));
  expect(resolver.resolve(["**/.ts"])).toBe("");
  expect(resolver.resolve(["**/.txt"])).toBe("");
  expect(resolver.resolve(["**/a.ts"])).toBe(resolver.resolve(["src/**/*.ts"]));
  expect(resolver.resolve(["**", "!**/.ts"])).toBe(resolver.resolve(["**"]));
  expect(() => resolver.resolve(["src**/a.ts"])).toThrow();
});
