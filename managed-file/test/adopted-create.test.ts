import { expect, test } from "bun:test";
import { lstat, readFile, readlink, symlink, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { type ManagedFile, PortablePath } from "@lando/sdk/schema";
import { writeFileAtomicScoped } from "@lando/state-store/atomic";
import { Effect } from "effect";
import { makeDiskBackend, makeManagedFileService } from "../src/service.ts";
import { fixture, ownerOnlyFileAccess, scoped } from "./transaction-fixture.ts";

const tests = [
  { mode: "file", prior: "adopted", targetKind: "file", timing: "before commit" },
  { mode: "block", prior: "adopted", targetKind: "file", timing: "before commit" },
  { mode: "file", prior: "adopted", targetKind: "dangling symlink", timing: "before commit" },
  { mode: "file", prior: "adopted", targetKind: "live symlink", timing: "before commit" },
  { mode: "file", prior: "adopted", targetKind: "dangling symlink", timing: "before apply" },
  { mode: "file", prior: "untracked", targetKind: "file", timing: "before commit" },
] as const;

for (const { mode, prior, targetKind, timing } of tests) {
  test(`${mode} mode refuses to create at an ${prior} path when a ${targetKind} appears ${timing}`, async () => {
    const { appRoot, dataRoot } = await fixture();
    const file: ManagedFile = {
      id: "test:adopted",
      owner: "test",
      path: PortablePath.make("adopted.txt"),
      mode,
      format: "text",
      content: { kind: "text", value: "managed content\n" },
    };
    const target = join(appRoot, file.path);
    const destination = join(appRoot, "user-owned.txt");
    const userContent = "user content\n";
    const backend = Effect.runSync(
      makeDiskBackend({
        defaultBase: () => appRoot,
        ledgerRoot: () => dataRoot,
        privateFileAccess: ownerOnlyFileAccess,
      }),
    );
    if (prior === "adopted") {
      const service = Effect.runSync(makeManagedFileService(backend));
      await scoped(service.apply([file]));
      await Effect.runPromise(service.adopt(file.path));
      await unlink(target);
    }
    const ledgerBefore = await Effect.runPromise(backend.peekLedger("plan"));
    expect(ledgerBefore.map((entry) => entry.state)).toEqual(prior === "adopted" ? ["adopted"] : []);
    if (targetKind === "live symlink") await writeFile(destination, userContent);
    const occupyTarget = () =>
      targetKind === "file" ? writeFile(target, userContent) : symlink(destination, target, "file");
    if (timing === "before apply") await occupyTarget();

    const racingService = Effect.runSync(
      makeManagedFileService(backend, {
        redactText: (text) => text,
        publish: (event) =>
          event._tag === "pre-managed-file-write" && timing === "before commit"
            ? Effect.promise(occupyTarget)
            : Effect.void,
      }),
    );
    const result = await scoped(Effect.result(racingService.apply([file])));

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
    expect(await Effect.runPromise(backend.peekLedger("plan"))).toEqual(ledgerBefore);
  });
}

test("a published adopted-file create advances the ledger even when stage cleanup fails", async () => {
  const { appRoot, dataRoot } = await fixture();
  const file: ManagedFile = {
    id: "test:adopted",
    owner: "test",
    path: PortablePath.make("adopted.txt"),
    mode: "file",
    format: "text",
    content: { kind: "text", value: "managed content\n" },
  };
  const target = join(appRoot, file.path);
  const backendOptions = {
    defaultBase: () => appRoot,
    ledgerRoot: () => dataRoot,
    privateFileAccess: ownerOnlyFileAccess,
  };
  const backend = Effect.runSync(makeDiskBackend(backendOptions));
  const service = Effect.runSync(makeManagedFileService(backend));
  await scoped(service.apply([file]));
  const original = await readFile(target, "utf8");
  await Effect.runPromise(service.adopt(file.path));
  await unlink(target);

  let cleanupAttempted = false;
  const cleanupFailureBackend = Effect.runSync(
    makeDiskBackend({
      ...backendOptions,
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
  const result = await scoped(Effect.result(writer.apply([file])));

  expect(cleanupAttempted).toBe(true);
  expect(await readFile(target, "utf8")).toBe(original);
  expect(result).toMatchObject({ _tag: "Success", success: { entries: [{ action: "create" }] } });
  expect((await Effect.runPromise(backend.peekLedger("plan")))[0]?.state).toBe("managed");
});
