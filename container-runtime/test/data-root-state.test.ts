import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";

import { dataRootStateOf, isLocalEngineEndpoint } from "../src/data-root-state.ts";

describe("isLocalEngineEndpoint", () => {
  test.each([
    ["/run/x.sock", true],
    ["unix:///run/x.sock", true],
    ["\\\\.\\pipe\\podman-lando", true],
    ["npipe:////./pipe/x", true],
    ["tcp://h:2375", false],
    ["https://h", false],
    ["npipe://server/pipe/x", false],
    ["ssh://h", false],
    ["unknown endpoint", false],
    [undefined, false],
  ])("%s is local: %s", (endpoint, expected) => {
    expect(isLocalEngineEndpoint(endpoint)).toBe(expected);
  });
});

describe("dataRootStateOf", () => {
  test("proves present, missing, malformed, and non-directory roots truthfully", async () => {
    const root = await mkdtemp(join(tmpdir(), "lando-holder-root-"));
    try {
      const dataRoot = join(root, "data");
      await mkdir(dataRoot);
      const file = join(root, "file");
      await writeFile(file, "x");
      expect(await Effect.runPromise(dataRootStateOf(dataRoot, "linux"))).toBe("present");
      expect(await Effect.runPromise(dataRootStateOf(join(root, "missing"), "linux"))).toBe("missing");
      expect(await Effect.runPromise(dataRootStateOf(join(file, "child"), "linux"))).toBe("missing");
      expect(await Effect.runPromise(dataRootStateOf(file, "linux"))).toBe("unknown");
      expect(await Effect.runPromise(dataRootStateOf("relative/root", "linux"))).toBe("unknown");
      expect(await Effect.runPromise(dataRootStateOf("//server/share", "linux"))).toBe("unknown");
      expect(await Effect.runPromise(dataRootStateOf("C:\\lando", "linux"))).toBe("unknown");
      expect(await Effect.runPromise(dataRootStateOf("\\server\\share", "win32"))).toBe("unknown");
      expect(await Effect.runPromise(dataRootStateOf(undefined, "linux"))).toBe("unknown");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("reports a deleted directory under a user-owned temp directory as missing", async () => {
    const root = await mkdtemp(join(tmpdir(), "lando-holder-deleted-"));
    try {
      const dataRoot = join(root, "data");
      await mkdir(dataRoot);
      await rm(dataRoot, { recursive: true });
      expect(await Effect.runPromise(dataRootStateOf(dataRoot, "linux"))).toBe("missing");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("keeps a dangling symlink at the root or an ancestor unknown", async () => {
    const root = await mkdtemp(join(tmpdir(), "lando-holder-symlink-"));
    try {
      const dangling = join(root, "dangling");
      await symlink(join(root, "nowhere"), dangling);
      expect(await Effect.runPromise(dataRootStateOf(dangling, "linux"))).toBe("unknown");
      expect(await Effect.runPromise(dataRootStateOf(join(dangling, "child"), "linux"))).toBe("unknown");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("keeps a root whose deepest existing ancestor is the filesystem root unknown", async () => {
    expect(await Effect.runPromise(dataRootStateOf("/lando-missing-root-probe/child", "linux"))).toBe(
      "unknown",
    );
  });

  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "keeps a root whose deepest existing ancestor is not owned by the current user unknown",
    async () => {
      const ownedPrefix = process.platform === "linux" ? "/proc" : "/etc";
      expect(await Effect.runPromise(dataRootStateOf(`${ownedPrefix}/lando-missing-root-probe`, "linux"))).toBe(
        "unknown",
      );
    },
  );

  test("keeps relative, parent-traversing, and NUL paths unknown", async () => {
    expect(await Effect.runPromise(dataRootStateOf("relative/root", "linux"))).toBe("unknown");
    expect(await Effect.runPromise(dataRootStateOf("/tmp/../tmp/lando-missing-probe", "linux"))).toBe(
      "unknown",
    );
    expect(await Effect.runPromise(dataRootStateOf("/tmp/lando\0missing", "linux"))).toBe("unknown");
  });
});
