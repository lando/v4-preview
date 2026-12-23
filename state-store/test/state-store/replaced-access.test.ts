import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  chmod,
  chown,
  mkdir,
  mkdtemp,
  open,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { makeLandoPaths } from "@lando/paths";
import { AbsolutePath } from "@lando/sdk/schema";
import { StateStore } from "@lando/sdk/services";
import { Effect, Schema } from "effect";
import { writeFileAtomic } from "../../src/atomic.ts";
import { applyFileAccess } from "../../src/replaced-access.ts";
import * as StateStoreLayer from "../../src/service.ts";

const windows = process.platform === "win32";
const modeOf = async (path: string) => (await stat(path)).mode & 0o777;

let dir = "";
let umask = 0;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "lando-replaced-access-"));
  umask = process.umask(0o022);
});
afterEach(async () => {
  process.umask(umask);
  await rm(dir, { recursive: true, force: true });
});

test.skipIf(windows).each([0o600, 0o640, 0o664, 0o755])("a replaced file keeps mode %o", async (mode) => {
  const file = join(dir, "config");
  await writeFile(file, "old");
  await chmod(file, mode);
  await writeFileAtomic(file, "new");
  expect(await readFile(file, "utf8")).toBe("new");
  expect(await modeOf(file)).toBe(mode);
});

test.skipIf(windows)("an explicit mode wins over the replaced file's mode", async () => {
  const file = join(dir, "config");
  await writeFile(file, "old", { mode: 0o600 });
  await writeFileAtomic(file, "new", { mode: 0o644 });
  expect(await modeOf(file)).toBe(0o644);
});

test.skipIf(windows)("the staged bytes stay private and a chmod made during the write is kept", async () => {
  const file = join(dir, "config");
  await writeFile(file, "old", { mode: 0o644 });
  let staged = 0;
  await writeFileAtomic(file, "new", {
    randomId: () => "stage",
    beforeCommit: async () => {
      staged = await modeOf(`${file}.tmp-stage`);
      await chmod(file, 0o640);
    },
  });
  expect(staged).toBe(0o600);
  expect(await modeOf(file)).toBe(0o640);
});

test.skipIf(windows)("a new file is 0644, which the umask can narrow and never widen", async () => {
  for (const [mask, mode] of [
    [0o002, 0o644],
    [0o077, 0o600],
  ] as const) {
    process.umask(mask);
    const file = join(dir, `new-${mask}`);
    await writeFileAtomic(file, "new");
    expect(await modeOf(file)).toBe(mode);
  }
});

test.skipIf(windows)("replacing a link to a directory creates a file with the default mode", async () => {
  await mkdir(join(dir, "folder"));
  const file = join(dir, "config");
  await symlink("folder", file);
  await writeFileAtomic(file, "new");
  expect(await readFile(file, "utf8")).toBe("new");
  expect(await modeOf(file)).toBe(0o644);
});

const otherGroup = process.getgroups?.().find((gid) => gid !== process.getgid?.());

test.skipIf(windows || otherGroup === undefined)("a replaced file keeps its group", async () => {
  const file = join(dir, "config");
  await writeFile(file, "old");
  await chown(file, process.getuid?.() ?? 0, otherGroup ?? 0);
  await chmod(file, 0o660);
  await writeFileAtomic(file, "new");
  expect((await stat(file)).gid).toBe(otherGroup ?? 0);
  expect(await modeOf(file)).toBe(0o660);
});

test.skipIf(windows || process.getuid?.() === 0).each([
  [0o640, 0o600],
  [0o664, 0o644],
])("a group the user is not in turns mode %o into %o", async (mode, expected) => {
  const file = join(dir, "stage");
  const handle = await open(file, "wx", 0o600);
  try {
    await applyFileAccess(handle, file, { mode, gid: 65_534 });
  } finally {
    await handle.close();
  }
  expect(await modeOf(file)).toBe(expected);
});

test.skipIf(windows)("a private Landofile lockfile stays private through its state bucket", async () => {
  const file = join(dir, ".lando.lock.yml");
  await writeFile(file, "old", { mode: 0o600 });
  await Effect.runPromise(
    Effect.gen(function* () {
      const store = yield* StateStore;
      const bucket = yield* store.open({
        root: { app: AbsolutePath.make(dir) },
        key: ".lando.lock.yml",
        schema: Schema.String,
        version: 1,
        codec: { encode: (value) => value, decode: (raw) => new TextDecoder().decode(raw) },
      });
      yield* bucket.set("new");
    }).pipe(
      Effect.provide(StateStoreLayer.layerAt(makeLandoPaths({ userDataRoot: join(dir, "data") }).roots)),
    ),
  );
  expect(await readFile(file, "utf8")).toContain("new");
  expect(await modeOf(file)).toBe(0o600);
});

const icacls = async (...args: readonly string[]) => {
  const child = Bun.spawn(["icacls.exe", ...args], { stdout: "ignore", stderr: "pipe" });
  if ((await child.exited) !== 0) throw new Error(await new Response(child.stderr).text());
};

/** The file's DACL in SDDL form, inheritance flags included. */
const sddl = async (file: string) => {
  const saved = join(dir, "saved-acl");
  await icacls(file, "/save", saved);
  const [name, descriptor] = (await readFile(saved, "utf16le")).replace("\uFEFF", "").split("\r\n");
  expect(name).toBe(basename(file));
  return descriptor ?? "";
};

const EVERYONE = "*S-1-1-0";

test.skipIf(!windows).each(["protected", "explicit", "inherited"] as const)(
  "a replaced file keeps its %s Windows access list",
  async (kind) => {
    // Given a file whose access list differs from what its folder gives a new file.
    const source = join(dir, "source");
    const target = join(dir, "target");
    await mkdir(source);
    await mkdir(target);
    const file = join(target, "config");
    if (kind === "inherited") {
      // A move keeps the entries inherited from the first folder.
      await icacls(source, "/grant", `${EVERYONE}:(OI)(CI)R`);
      await writeFile(join(source, "config"), "old");
      await rename(join(source, "config"), file);
    } else {
      await writeFile(file, "old");
      if (kind === "protected") await icacls(file, "/inheritance:r", "/grant:r", `${EVERYONE}:F`);
      else await icacls(file, "/grant", `${EVERYONE}:R`);
    }
    const before = await sddl(file);
    await writeFile(join(target, "fresh"), "");
    expect(before).not.toBe(await sddl(join(target, "fresh")));

    // When Lando replaces it.
    let staged = "";
    await writeFileAtomic(file, "new", {
      randomId: () => "stage",
      beforeCommit: async () => {
        staged = await sddl(`${file}.tmp-stage`);
      },
    });

    // Then the file and its staged bytes had the same access list.
    expect(await readFile(file, "utf8")).toBe("new");
    expect(staged).toBe(before);
    expect(await sddl(file)).toBe(before);
  },
);

test.skipIf(!windows)(
  "a write fails when Windows refuses to show the replaced file's access list",
  async () => {
    const file = join(dir, "config");
    await writeFile(file, "original");
    // An OWNER RIGHTS entry takes away the owner's implicit right to read the list. The folder still allows deletion.
    await icacls(file, "/grant", "*S-1-3-4:(RD)");
    await icacls(file, "/deny", `${EVERYONE}:(RC)`);
    await expect(writeFileAtomic(file, "new")).rejects.toMatchObject({
      code: "EACCES",
      message: expect.stringContaining("(error 5)"),
    });
    // Reading the bytes needs the refused right too, so compare the size.
    expect((await stat(file)).size).toBe("original".length);
    expect(await readdir(dir)).toEqual(["config"]);
  },
);
