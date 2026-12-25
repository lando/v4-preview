import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Effect, Option, Result, Schema } from "effect";
import { refreshInstallRecord } from "../../src/install/owned-executable.ts";
import {
  InstallRecord,
  decodeInstallRecord,
  installRecordOwnsDestination,
  readInstallRecord,
  recordInstallShellProfile,
  verifyInstallRecordOwnership,
} from "../../src/install/record.ts";
import * as BunFileSystem from "../../src/services/file-system.ts";

const digest = "a".repeat(64);
const executable = {
  path: resolve("lando4"),
  sha256: digest,
  size: 4,
  channel: "dev",
  platform: "linux-x64",
};
const record = {
  version: 1,
  data: { executable, shellProfiles: [{ path: "/home/test/.profile", blockSha256: digest }] },
} as const;
const regular = { isFile: true, isSymbolicLink: false, isDirectory: false, size: 4 };
const pending = { sha256: "b".repeat(64), size: 9, releaseVersion: "4.3.0" };
const recordWithPending = {
  ...record,
  data: { ...record.data, executable: { ...executable, pending } },
} as const;

describe("install record decoding", () => {
  test.each([undefined, "4.0.0-dev.1"])("accepts canonical v1 with releaseVersion %s", (releaseVersion) => {
    // Given
    const input = {
      ...record,
      data: {
        ...record.data,
        executable: { ...executable, ...(releaseVersion === undefined ? {} : { releaseVersion }) },
      },
    };
    // When
    const result = Effect.runSync(decodeInstallRecord(JSON.stringify(input), "record.json"));
    // Then
    expect(result).toEqual(input);
    expect(Schema.is(InstallRecord)(result)).toBe(true);
  });

  test("accepts a v1 record carrying a pending update candidate", () => {
    // Given a candidate recorded before publication (#2090) / When decoded
    const result = Effect.runSync(decodeInstallRecord(JSON.stringify(recordWithPending), "record.json"));
    // Then it round-trips whole.
    expect(result).toEqual(recordWithPending);
    expect(Schema.is(InstallRecord)(result)).toBe(true);
  });

  const cases = [
    { name: "future version", value: { ...record, version: 2 }, reason: "unsupported-version" },
    {
      name: "missing digest",
      value: { ...record, data: { ...record.data, executable: { ...executable, sha256: undefined } } },
      reason: "schema",
    },
    ...["bad", "A".repeat(64), "g".repeat(64)].map((sha256) => ({
      name: `digest ${sha256}`,
      value: { ...record, data: { ...record.data, executable: { ...executable, sha256 } } },
      reason: "schema",
    })),
    ...[-1, 1.5].map((size) => ({
      name: `size ${size}`,
      value: { ...record, data: { ...record.data, executable: { ...executable, size } } },
      reason: "schema",
    })),
    {
      name: "bad block digest",
      value: {
        ...record,
        data: { ...record.data, shellProfiles: [{ path: ".profile", blockSha256: "bad" }] },
      },
      reason: "schema",
    },
    { name: "missing version", value: { data: record.data }, reason: "schema" },
    { name: "null", value: null, reason: "schema" },
    ...[
      { ...pending, sha256: "bad" },
      { ...pending, size: -1 },
      { ...pending, size: 1.5 },
      { sha256: pending.sha256, size: pending.size },
      { ...pending, extra: true },
      "candidate",
    ].map((candidate) => ({
      name: `pending ${JSON.stringify(candidate)}`,
      value: {
        ...record,
        data: { ...record.data, executable: { ...executable, pending: candidate } },
      },
      reason: "schema",
    })),
  ];
  test.each(cases)("rejects $name", ({ value, reason }) => {
    // Given / When
    const result = Effect.runSync(Effect.result(decodeInstallRecord(JSON.stringify(value), "record.json")));
    // Then
    expect(Result.isFailure(result)).toBe(true);
    if (Result.isFailure(result))
      expect(result.failure).toMatchObject({ _tag: "InstallRecordError", reason, file: "record.json" });
  });
  test("rejects non-JSON text", () => {
    // Given / When
    const result = Effect.runSync(Effect.result(decodeInstallRecord("not json", "record.json")));
    // Then
    expect(Result.isFailure(result)).toBe(true);
    if (Result.isFailure(result))
      expect(result.failure).toMatchObject({ _tag: "InstallRecordError", reason: "invalid-json" });
  });
});

describe("destination ownership", () => {
  test.each([executable.path, resolve("subdir", "..", "lando4")])(
    "owns matching resolved path %s",
    (destination) => {
      // Given / When
      const result = installRecordOwnsDestination(record, destination, regular, digest);
      // Then
      expect(result).toEqual({ owned: true });
    },
  );
  test.each([
    { name: "installed binary while a candidate is pending", stat: regular, hash: digest },
    {
      name: "pending candidate published before an interruption (#2090)",
      stat: { ...regular, size: pending.size },
      hash: pending.sha256,
    },
  ])("owns $name", ({ stat, hash }) => {
    // Given a record whose update was interrupted around publication / When judged
    const result = installRecordOwnsDestination(recordWithPending, executable.path, stat, hash);
    // Then either whole candidate proves ownership.
    expect(result).toEqual({ owned: true });
  });
  test.each([
    {
      name: "pending digest with the installed size",
      stat: regular,
      hash: pending.sha256,
      reason: "size-mismatch",
    },
    {
      name: "installed digest with the pending size",
      stat: { ...regular, size: pending.size },
      hash: digest,
      reason: "size-mismatch",
    },
    {
      name: "foreign digest with the pending size",
      stat: { ...regular, size: pending.size },
      hash: "c".repeat(64),
      reason: "digest-mismatch",
    },
  ])("rejects $name", ({ stat, hash, reason }) => {
    // Given a digest/size pair split across candidates / When judged
    const result = installRecordOwnsDestination(recordWithPending, executable.path, stat, hash);
    // Then no candidate matches whole.
    expect(result).toEqual({ owned: false, reason });
  });
  test.each([
    {
      name: "different path",
      destination: resolve("other"),
      stat: regular,
      hash: digest,
      reason: "path-mismatch",
    },
    {
      name: "parent-relative different path",
      destination: "../lando4",
      stat: regular,
      hash: digest,
      reason: "path-mismatch",
    },
    {
      name: "symlink",
      destination: executable.path,
      stat: { ...regular, isSymbolicLink: true },
      hash: digest,
      reason: "not-regular-file",
    },
    {
      name: "directory",
      destination: executable.path,
      stat: { ...regular, isDirectory: true },
      hash: digest,
      reason: "not-regular-file",
    },
    {
      name: "special file",
      destination: executable.path,
      stat: { ...regular, isFile: false },
      hash: digest,
      reason: "not-regular-file",
    },
    {
      name: "digest drift",
      destination: executable.path,
      stat: regular,
      hash: "b".repeat(64),
      reason: "digest-mismatch",
    },
    {
      name: "size drift",
      destination: executable.path,
      stat: { ...regular, size: 5 },
      hash: digest,
      reason: "size-mismatch",
    },
  ])("rejects $name", ({ destination, stat, hash, reason }) => {
    // Given / When
    const result = installRecordOwnsDestination(record, destination, stat, hash);
    // Then
    expect(result).toEqual({ owned: false, reason });
  });
});

describe("install record filesystem integration", () => {
  test("keeps an inspection failure distinct from a missing install record", async () => {
    const root = await mkdtemp(join(tmpdir(), "lando-record-inspection-"));
    try {
      const loop = join(root, "loop");
      await symlink(loop, loop);
      const result = await Effect.runPromise(
        readInstallRecord(join(loop, "record.json")).pipe(Effect.provide(BunFileSystem.layer), Effect.result),
      );
      expect(Result.isFailure(result)).toBe(true);
      if (Result.isFailure(result)) {
        expect(result.failure.cause).toMatchObject({ _tag: "FileIoError", path: join(loop, "record.json") });
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test.each(["absent", "regular", "symlink", "directory", "corrupt"] as const)(
    "reads %s record",
    async (kind) => {
      // Given
      const root = await mkdtemp(join(tmpdir(), "lando-install-record-"));
      try {
        const file = join(root, "record.json");
        switch (kind) {
          case "absent":
            break;
          case "regular":
            await writeFile(file, JSON.stringify(record));
            break;
          case "symlink":
            await symlink(join(root, "missing-target"), file);
            break;
          case "directory":
            await mkdir(file);
            break;
          case "corrupt":
            await writeFile(file, "{");
            break;
        }
        // When
        const result = await Effect.runPromise(
          readInstallRecord(file).pipe(Effect.result, Effect.provide(BunFileSystem.layer)),
        );
        // Then
        if (kind === "absent" || kind === "regular") {
          expect(result).toEqual(Result.succeed(kind === "absent" ? Option.none() : Option.some(record)));
        } else {
          expect(Result.isFailure(result)).toBe(true);
          if (Result.isFailure(result))
            expect(result.failure).toMatchObject({
              _tag: "InstallRecordError",
              reason: kind === "corrupt" ? "invalid-json" : "not-regular-file",
            });
        }
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  test.each(["owned", "no-record", "symlink", "directory", "digest-mismatch", "size-mismatch"] as const)(
    "verifies %s destination",
    async (kind) => {
      // Given
      const root = await mkdtemp(join(tmpdir(), "lando-install-ownership-"));
      try {
        const file = join(root, "record.json");
        const destination = join(root, "lando4");
        const bytes = "lando";
        const sha256 = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
        const input = {
          ...record,
          data: {
            ...record.data,
            executable: { ...executable, path: destination, sha256, size: kind === "size-mismatch" ? 6 : 5 },
          },
        };
        if (kind !== "no-record") await writeFile(file, JSON.stringify(input));
        if (kind === "symlink") await symlink(join(root, "absent"), destination);
        else if (kind === "directory") await mkdir(destination);
        else if (kind !== "no-record")
          await writeFile(destination, kind === "digest-mismatch" ? "drift" : bytes);
        // When
        const result = await Effect.runPromise(
          verifyInstallRecordOwnership(file, destination).pipe(Effect.provide(BunFileSystem.layer)),
        );
        // Then
        expect(result).toEqual(
          kind === "owned"
            ? { owned: true }
            : {
                owned: false,
                reason: kind === "symlink" || kind === "directory" ? "not-regular-file" : kind,
              },
        );
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  test("verifies a destination matching only the pending candidate", async () => {
    // Given an update interrupted after publishing the candidate (#2090):
    // the binary on disk is the candidate, the record still names the old
    // executable as current.
    const root = await mkdtemp(join(tmpdir(), "lando-install-pending-"));
    try {
      const file = join(root, "record.json");
      const destination = join(root, "lando4");
      const candidate = "candidate-binary";
      await writeFile(destination, candidate);
      await writeFile(
        file,
        JSON.stringify({
          ...record,
          data: {
            ...record.data,
            executable: {
              ...executable,
              path: destination,
              pending: {
                sha256: new Bun.CryptoHasher("sha256").update(candidate).digest("hex"),
                size: candidate.length,
                releaseVersion: "4.3.0",
              },
            },
          },
        }),
      );
      // When ownership is verified / Then the candidate is owned.
      const result = await Effect.runPromise(
        verifyInstallRecordOwnership(file, destination).pipe(Effect.provide(BunFileSystem.layer)),
      );
      expect(result).toEqual({ owned: true });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("recording shell profiles", () => {
  const withRecord = async (run: (file: string) => Promise<void>) => {
    const root = await mkdtemp(join(tmpdir(), "lando-install-record-profiles-"));
    try {
      const file = join(root, "record.json");
      await writeFile(file, JSON.stringify({ ...record, data: { ...record.data, shellProfiles: [] } }));
      await run(file);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  };
  const profile = (index: number) => ({ path: `/home/test/profile-${index}`, blockSha256: digest });
  const recorded = async (file: string) =>
    Effect.runPromise(decodeInstallRecord(await readFile(file, "utf8"), file));

  test(
    "keeps every profile that concurrent setups record",
    () =>
      withRecord(async (file) => {
        // When four setup processes record ten profiles each at the same time.
        const script = [
          `import { Effect } from "effect";`,
          `import { recordInstallShellProfile } from ${JSON.stringify(resolve(import.meta.dir, "../../src/install/record.ts"))};`,
          `import * as BunFileSystem from ${JSON.stringify(resolve(import.meta.dir, "../../src/services/file-system.ts"))};`,
          "const [file, writer] = process.argv.slice(1);",
          "for (let index = 0; index < 10; index++) {",
          `  await Effect.runPromise(recordInstallShellProfile(file, { path: \`/home/test/\${writer}-\${index}\`, blockSha256: "${digest}" }).pipe(Effect.provide(BunFileSystem.layer)));`,
          "}",
        ].join("\n");
        const writers = ["a", "b", "c", "d"];
        const exits = await Promise.all(
          writers.map(
            (writer) =>
              Bun.spawn([process.execPath, "-e", script, file, writer], {
                stdout: "ignore",
                stderr: "inherit",
              }).exited,
          ),
        );
        expect(exits).toEqual([0, 0, 0, 0]);

        // Then none of them was lost to another's rewrite.
        const result = await recorded(file);
        expect(result.data.shellProfiles.map(({ path }) => path).sort()).toEqual(
          writers
            .flatMap((writer) => Array.from({ length: 10 }, (_, index) => `/home/test/${writer}-${index}`))
            .sort(),
        );
      }),
    30_000,
  );

  test("an update that read the record earlier keeps a profile recorded meanwhile", () =>
    withRecord(async (file) => {
      // Given an update holding the record it read before setup recorded a profile.
      const before = await recorded(file);
      await Effect.runPromise(
        recordInstallShellProfile(file, profile(1)).pipe(Effect.provide(BunFileSystem.layer)),
      );

      // When the update rewrites the record for its new executable.
      await Effect.runPromise(
        refreshInstallRecord({
          recordFile: file,
          record: before,
          sha256: "b".repeat(64),
          size: 5,
          releaseVersion: "4.1.0",
        }),
      );

      // Then the record names the new executable and still lists the profile.
      const result = await recorded(file);
      expect(result.data.executable).toMatchObject({
        sha256: "b".repeat(64),
        size: 5,
        releaseVersion: "4.1.0",
      });
      expect(result.data.shellProfiles).toEqual([profile(1)]);
    }));

  test("recording a profile keeps a pending update candidate", () =>
    withRecord(async (file) => {
      // Given a candidate recorded before publication (#2090).
      await writeFile(
        file,
        JSON.stringify({
          ...record,
          data: { ...record.data, executable: { ...executable, pending }, shellProfiles: [] },
        }),
      );
      // When setup records a shell profile meanwhile.
      await Effect.runPromise(
        recordInstallShellProfile(file, profile(1)).pipe(Effect.provide(BunFileSystem.layer)),
      );
      // Then the candidate survives for the interrupted update.
      const result = await recorded(file);
      expect(result.data.executable.pending).toEqual(pending);
      expect(result.data.shellProfiles).toEqual([profile(1)]);
    }));

  test("never creates a record", async () => {
    const root = await mkdtemp(join(tmpdir(), "lando-install-record-absent-"));
    try {
      const file = join(root, "install", "record.json");
      const listed = await Effect.runPromise(
        recordInstallShellProfile(file, profile(1)).pipe(Effect.provide(BunFileSystem.layer)),
      );
      expect(listed).toBe(false);
      // Not even the directory the record and its lock would live in.
      expect(await readdir(root)).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
