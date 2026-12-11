import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ManagedFileError } from "@lando/sdk/errors";
import { AbsolutePath, type ManagedFile, PortablePath } from "@lando/sdk/schema";
import { Cause, Effect, Exit, Option, type Scope } from "effect";

import { makeDiskBackend, makeManagedFileService } from "../src/service.ts";
import { makeTestManagedFileStore } from "./support.ts";

const run = <A, E>(effect: Effect.Effect<A, E, never>): Promise<A> => Effect.runPromise(effect);
const runScoped = <A, E>(effect: Effect.Effect<A, E, Scope.Scope>): Promise<A> =>
  Effect.runPromise(Effect.scoped(effect));

const managedError = async <A>(
  effect: Effect.Effect<A, ManagedFileError, never>,
): Promise<ManagedFileError> => {
  const exit = await Effect.runPromiseExit(effect);
  if (Exit.isFailure(exit)) {
    const error = Option.getOrThrow(Cause.findErrorOption(exit.cause));
    if (error instanceof ManagedFileError) return error;
  }
  throw new Error("expected a ManagedFileError failure");
};

const textFile = (path: string, value: string, overrides: Partial<ManagedFile> = {}): ManagedFile => ({
  id: `test:${path}`,
  owner: "test",
  path: PortablePath.make(path),
  mode: "file",
  format: "text",
  content: { kind: "text", value },
  ...overrides,
});

describe("ManagedFileService (in-memory)", () => {
  test("creates, updates, skips unchanged, skips adopted, and removes marked files", async () => {
    const store = await run(makeTestManagedFileStore());
    const v1 = textFile("notes.txt", "version 1\n");

    const planned = await run(store.service.plan([v1]));
    expect(planned.entries).toEqual([{ id: v1.id, path: v1.path, action: "create" }]);

    const created = await runScoped(store.service.apply([v1]));
    expect(created.entries[0]?.action).toBe("create");
    expect(store.read("notes.txt")).toContain("lando-generated:test:notes.txt");
    expect(store.read("notes.txt")).toContain("version 1\n");

    const unchanged = await runScoped(store.service.apply([v1]));
    expect(unchanged.entries[0]?.action).toBe("skip-unchanged");

    const v2 = textFile("notes.txt", "version 2\n");
    const updated = await runScoped(store.service.apply([v2]));
    expect(updated.entries[0]?.action).toBe("update");
    expect(store.read("notes.txt")).toContain("version 2\n");

    // Removing the ownership marker adopts the file so apply and remove leave it untouched.
    store.seed("notes.txt", "user owned\n");
    const adopted = await runScoped(store.service.apply([v2]));
    expect(adopted.entries[0]?.action).toBe("skip-adopted");
    expect(store.read("notes.txt")).toBe("user owned\n");

    const skipRemove = await run(store.service.remove({ id: v2.id, path: v2.path }));
    expect(skipRemove.entries).toEqual([]);
    expect(store.read("notes.txt")).toBe("user owned\n");

    // Re-create on a fresh path and remove cleanly.
    const removable = textFile("temp.txt", "bye\n");
    await runScoped(store.service.apply([removable]));
    const removed = await run(store.service.remove({ id: removable.id, path: removable.path }));
    expect(removed.entries).toEqual([{ id: removable.id, path: removable.path, action: "update" }]);
    expect(store.read("temp.txt")).toBeNull();
  });

  test("rejects path escape and unsupported keys/template modes", async () => {
    const store = await run(makeTestManagedFileStore());

    const escaped = await managedError(
      Effect.scoped(store.service.apply([textFile("../escape.txt", "x\n")])),
    );
    expect(escaped.reason).toBe("path");

    const keys = await managedError(
      Effect.scoped(store.service.apply([textFile("k.json", "{}", { mode: "keys", format: "json" })])),
    );
    expect(keys.reason).toBe("format");

    const tmpl = await managedError(
      Effect.scoped(
        store.service.apply([textFile("t.txt", "", { content: { kind: "inline", template: "hi" } })]),
      ),
    );
    expect(tmpl.reason).toBe("format");
  });
});

describe("ManagedFileService (disk backend)", () => {
  test("creates nested files, respects base overrides, and rejects symlink escapes", async () => {
    const base = await realpath(await mkdtemp(join(tmpdir(), "lando-mfs-base-")));
    const outside = await realpath(await mkdtemp(join(tmpdir(), "lando-mfs-out-")));
    try {
      const backend = await run(makeDiskBackend({ defaultBase: () => base }));
      const service = await run(makeManagedFileService(backend));

      const nested = textFile("sub/dir/file.txt", "nested\n", { base: AbsolutePath.make(base) });
      const created = await runScoped(service.apply([nested]));
      expect(created.entries[0]?.action).toBe("create");
      expect(await readFile(join(base, "sub/dir/file.txt"), "utf8")).toContain("nested\n");

      await writeFile(join(outside, "secret.txt"), "outside\n");
      await symlink(outside, join(base, "escape-link"));
      const escaped = await managedError(
        Effect.scoped(service.apply([textFile("escape-link/secret.txt", "overwrite\n")])),
      );
      expect(escaped.reason).toBe("path");
      expect(await readFile(join(outside, "secret.txt"), "utf8")).toBe("outside\n");
    } finally {
      await rm(base, { recursive: true, force: true });
      await rm(outside, { recursive: true, force: true });
    }
  });
});
