import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Effect } from "effect";
import { decodeInstallRecord, readInstallRecord, recordInstallShellProfile } from "../../src/install/record";
import * as BunFileSystem from "../../src/services/file-system";

const build = { sha256: "a".repeat(64), size: 4, version: "4.0.0-dev.1" };
const input = <const Builds extends readonly unknown[]>(builds: Builds) => ({
  version: 1 as const,
  data: { executable: { path: resolve("lando"), builds }, shellProfiles: [] },
});

test("decodes the bounded build inventory", () => {
  const record = input([build, { ...build, sha256: "b".repeat(64), version: "4.0.0-dev.2" }]);
  expect(Effect.runSync(decodeInstallRecord(JSON.stringify(record), "record.json"))).toEqual(record);
});

test.each([
  ["future format", JSON.stringify({ ...input([build]), version: 2 }), "unsupported-version"],
  ["invalid JSON", "{", "invalid-json"],
  ["empty inventory", JSON.stringify(input([])), "schema"],
  ["too many builds", JSON.stringify(input([build, build, build, build])), "schema"],
  ["duplicate builds", JSON.stringify(input([build, build])), "schema"],
  ["invalid digest", JSON.stringify(input([{ ...build, sha256: "x".repeat(64) }])), "schema"],
  ["invalid size", JSON.stringify(input([{ ...build, size: -4 }])), "schema"],
  ["missing version", JSON.stringify(input([{ sha256: build.sha256, size: build.size }])), "schema"],
])("refuses a record with %s", (_name, json, reason) => {
  expect(Effect.runSync(Effect.result(decodeInstallRecord(json, "record.json")))).toMatchObject({
    failure: { _tag: "InstallRecordError", reason },
  });
});

test("keeps a symlink, directory, and inspection failure distinct from an absent record", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-install-read-"));
  try {
    const broken = join(root, "broken");
    const directory = join(root, "directory");
    await mkdir(directory);
    await symlink(broken, broken);
    expect(await Effect.runPromise(readInstallRecord(join(root, "absent")))).toBeUndefined();
    for (const target of [directory, broken]) {
      expect(await Effect.runPromise(Effect.result(readInstallRecord(target)))).toMatchObject({
        failure: { reason: "not-regular-file" },
      });
    }
    expect(
      await Effect.runPromise(Effect.result(readInstallRecord(join(broken, "record.json")))),
    ).toMatchObject({
      failure: { reason: "io" },
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("setup records every profile from concurrent writers without creating an install record", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-install-profiles-"));
  try {
    const file = join(root, "record.json");
    const profiles = ["bash", "zsh", "fish", "csh"].map((shell) => ({
      path: join(root, shell),
      blockSha256: build.sha256,
    }));
    const first = profiles[0];
    if (first === undefined) throw new Error("Missing profile fixture.");
    expect(
      await Effect.runPromise(
        recordInstallShellProfile(file, first).pipe(Effect.provide(BunFileSystem.layer)),
      ),
    ).toBe(false);
    expect(await readdir(root)).toEqual([]);
    await writeFile(file, JSON.stringify(input([build])));
    const script = [
      'import { Effect } from "effect";',
      `import { recordInstallShellProfile } from ${JSON.stringify(resolve(import.meta.dir, "../../src/install/record.ts"))};`,
      `import * as BunFileSystem from ${JSON.stringify(resolve(import.meta.dir, "../../src/services/file-system.ts"))};`,
      "const [file, profile] = process.argv.slice(1);",
      "await Effect.runPromise(recordInstallShellProfile(file, JSON.parse(profile)).pipe(Effect.provide(BunFileSystem.layer)));",
    ].join("\n");
    expect(
      await Promise.all(
        profiles.map(
          (profile) =>
            Bun.spawn([process.execPath, "-e", script, file, JSON.stringify(profile)], { stderr: "inherit" })
              .exited,
        ),
      ),
    ).toEqual([0, 0, 0, 0]);
    const record = await Effect.runPromise(readInstallRecord(file));
    expect(record?.data.shellProfiles.map(({ path }) => path).sort()).toEqual(
      profiles.map(({ path }) => path).sort(),
    );
    expect(record?.data.executable.builds).toEqual([build]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);
