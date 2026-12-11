import { afterEach, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { makeDiskBackend } from "../src/service.ts";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});
const makeAppRoot = async () => {
  const root = await fs.realpath(await fs.mkdtemp(join(tmpdir(), "lando-mf-contain-")));
  roots.push(root);
  return root;
};

for (const path of ["..local/missing/file", "."]) {
  test(`allows managed-file target ${path}`, async () => {
    const appRoot = await makeAppRoot();
    const backend = await Effect.runPromise(makeDiskBackend({ defaultBase: () => appRoot }));
    const result = await Effect.runPromise(backend.resolveTarget(appRoot, path, "apply"));
    expect(result).toBe(join(appRoot, path));
  });
}

test("propagates injected target EACCES as IO without climbing", async () => {
  const appRoot = await makeAppRoot();
  const backend = await Effect.runPromise(makeDiskBackend({ defaultBase: () => appRoot }));
  const denied = Object.assign(new Error("denied"), { code: "EACCES" });
  const lookup = spyOn(fs, "realpath").mockResolvedValueOnce(appRoot).mockRejectedValueOnce(denied);
  try {
    const result = await Effect.runPromise(Effect.result(backend.resolveTarget(appRoot, "file", "apply")));
    expect(result._tag).toBe("Failure");
    if (result._tag === "Failure") {
      expect(result.failure.reason).toBe("io");
      expect(result.failure.cause).toBe(denied);
    }
    expect(lookup.mock.calls.map(([path]) => path)).toEqual([appRoot, join(appRoot, "file")]);
  } finally {
    lookup.mockRestore();
  }
});

test("keeps the managed-file base fallback separate from target EACCES policy", async () => {
  const appRoot = await makeAppRoot();
  const backend = await Effect.runPromise(makeDiskBackend({ defaultBase: () => appRoot }));
  const denied = Object.assign(new Error("denied"), { code: "EACCES" });
  const lookup = spyOn(fs, "realpath").mockRejectedValueOnce(denied);
  try {
    const result = await Effect.runPromise(backend.resolveTarget(appRoot, "missing/file", "apply"));
    expect(result).toBe(join(appRoot, "missing", "file"));
  } finally {
    lookup.mockRestore();
  }
});

test("rejects redirected missing suffixes through an in-root symlink", async () => {
  const appRoot = await makeAppRoot();
  await fs.mkdir(join(appRoot, "actual"));
  await fs.symlink(join(appRoot, "actual"), join(appRoot, "alias"), "junction");
  const backend = await Effect.runPromise(makeDiskBackend({ defaultBase: () => appRoot }));
  const result = await Effect.runPromise(
    Effect.result(backend.resolveTarget(appRoot, "alias/missing/file", "apply")),
  );
  expect(result).toMatchObject({ _tag: "Failure", failure: { reason: "path" } });
});

for (const code of ["ENOENT", "ENOTDIR"]) {
  test(`climbs past injected target ${code}`, async () => {
    const appRoot = await makeAppRoot();
    const backend = await Effect.runPromise(makeDiskBackend({ defaultBase: () => appRoot }));
    const missing = Object.assign(new Error("missing"), { code });
    const lookup = spyOn(fs, "realpath").mockResolvedValueOnce(appRoot).mockRejectedValueOnce(missing);
    try {
      const result = await Effect.runPromise(backend.resolveTarget(appRoot, "file", "apply"));
      expect(result).toBe(join(appRoot, "file"));
      expect(lookup.mock.calls.map(([path]) => path)).toEqual([appRoot, join(appRoot, "file"), appRoot]);
    } finally {
      lookup.mockRestore();
    }
  });
}
