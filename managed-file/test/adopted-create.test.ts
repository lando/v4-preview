import { afterEach, expect, test } from "bun:test";
import { lstat, mkdtemp, readFile, readlink, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ManagedFile, PortablePath } from "@lando/sdk/schema";
import { writeFileAtomicScoped } from "@lando/state-store/atomic";
import { Effect } from "effect";
import { makeDiskBackend, makeManagedFileService } from "../src/service.ts";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
const makeAppRoot = async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "lando-mf-create-")));
  roots.push(root);
  return root;
};

const cases = [
  { mode: "file", targetKind: "file" },
  { mode: "block", targetKind: "file" },
  { mode: "file", targetKind: "dangling symlink" },
  { mode: "file", targetKind: "live symlink" },
] as const;

for (const { mode, targetKind } of cases) {
  test(`${mode} mode refuses to create when a ${targetKind} appears before commit`, async () => {
    const appRoot = await makeAppRoot();
    const file: ManagedFile = {
      id: "test:create",
      owner: "test",
      path: PortablePath.make("target.txt"),
      mode,
      format: "text",
      content: { kind: "text", value: "managed content\n" },
    };
    const target = join(appRoot, file.path);
    const destination = join(appRoot, "user-owned.txt");
    const userContent = "user content\n";
    const backend = Effect.runSync(makeDiskBackend({ defaultBase: () => appRoot }));
    if (targetKind === "live symlink") await writeFile(destination, userContent);
    const occupyTarget = () =>
      targetKind === "file" ? writeFile(target, userContent) : symlink(destination, target, "file");

    const racingService = Effect.runSync(
      makeManagedFileService(backend, {
        redactText: (text) => text,
        publish: (event) =>
          event._tag === "pre-managed-file-write" ? Effect.promise(occupyTarget) : Effect.void,
      }),
    );
    const result = await Effect.runPromise(Effect.scoped(Effect.result(racingService.apply([file]))));

    if (targetKind === "file") {
      expect(await readFile(target, "utf8")).toBe(userContent);
    } else {
      expect((await lstat(target)).isSymbolicLink()).toBe(true);
      expect(await readlink(target)).toBe(destination);
    }
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "ManagedFileError", reason: "conflict", operation: "apply", path: file.path },
    });
  });
}

test("a published file create succeeds even when stage cleanup fails", async () => {
  const appRoot = await makeAppRoot();
  const file: ManagedFile = {
    id: "test:create",
    owner: "test",
    path: PortablePath.make("target.txt"),
    mode: "file",
    format: "text",
    content: { kind: "text", value: "managed content\n" },
  };
  let cleanupAttempted = false;
  const cleanupFailureBackend = Effect.runSync(
    makeDiskBackend({
      defaultBase: () => appRoot,
      atomicWrite: (path, content, options) =>
        writeFileAtomicScoped(path, content, {
          ...options,
          removeFile: async () => {
            cleanupAttempted = true;
            throw Object.assign(new Error("cannot unlink stage"), { code: "EPERM" });
          },
        }),
    }),
  );
  const writer = Effect.runSync(makeManagedFileService(cleanupFailureBackend));
  const result = await Effect.runPromise(Effect.scoped(Effect.result(writer.apply([file]))));

  expect(cleanupAttempted).toBe(true);
  expect(await readFile(join(appRoot, file.path), "utf8")).toContain("managed content\n");
  expect(result).toMatchObject({ _tag: "Success", success: { entries: [{ action: "create" }] } });
});
