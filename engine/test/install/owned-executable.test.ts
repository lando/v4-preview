import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type InstallOwnershipError,
  clearPendingInstallCandidate,
  isLandoExecutableName,
  recordPendingInstallCandidate,
  refreshInstallRecord,
  resolveOwnedExecutable,
} from "@lando/engine/install/owned-executable";
import { decodeInstallRecord } from "@lando/engine/install/record";
import { Effect, Result } from "effect";

const roots: string[] = [];

const makeRoot = async (): Promise<string> => {
  const root = await mkdtemp(join(tmpdir(), "lando-owned-exec-"));
  roots.push(root);
  return root;
};

afterAll(async () => {
  await Promise.all(roots.map((root) => Bun.$`rm -rf ${root}`.quiet().nothrow()));
});

const sha256 = (bytes: Uint8Array | string): string => createHash("sha256").update(bytes).digest("hex");

interface Seed {
  readonly root: string;
  readonly recordFile: string;
  readonly executablePath: string;
  readonly bytes: string;
}

const seed = async (
  options: {
    readonly executableName?: string;
    readonly bytes?: string;
    readonly recordOverrides?: Record<string, unknown>;
    readonly writeExecutable?: boolean;
  } = {},
): Promise<Seed> => {
  const root = await makeRoot();
  const binDir = join(root, "bin");
  await mkdir(binDir, { recursive: true });
  const executablePath = join(binDir, options.executableName ?? "lando");
  const bytes = options.bytes ?? "lando4-binary";
  if (options.writeExecutable !== false) {
    await writeFile(executablePath, bytes);
    await chmod(executablePath, 0o755);
  }
  const recordFile = join(root, "install", "record.json");
  await mkdir(join(root, "install"), { recursive: true });
  await writeFile(
    recordFile,
    JSON.stringify({
      version: 1,
      data: {
        executable: {
          path: executablePath,
          sha256: sha256(bytes),
          size: Buffer.byteLength(bytes),
          channel: "stable",
          platform: "linux-x64",
          releaseVersion: "4.2.0",
          ...(options.recordOverrides ?? {}),
        },
        shellProfiles: [{ path: join(root, ".bashrc"), blockSha256: "a".repeat(64) }],
      },
    }),
    { mode: 0o600 },
  );
  return { root, recordFile, executablePath, bytes };
};

const refusal = async (
  effect: Effect.Effect<unknown, InstallOwnershipError>,
): Promise<InstallOwnershipError> => {
  const outcome = await Effect.runPromise(Effect.result(effect));
  if (Result.isSuccess(outcome)) throw new Error("expected an ownership refusal");
  return outcome.failure;
};

describe("Lando executable name rule", () => {
  test("accepts canonical and persisted earlier names per platform", () => {
    expect(isLandoExecutableName("/usr/local/bin/lando4", "linux")).toBe(true);
    expect(isLandoExecutableName("/usr/local/bin/lando", "linux")).toBe(true);
    expect(isLandoExecutableName("/usr/local/bin/lando4.exe", "linux")).toBe(false);
    expect(isLandoExecutableName("/usr/local/bin/lando4-old", "linux")).toBe(false);
    expect(isLandoExecutableName("C:\\lando\\lando4.exe", "win32")).toBe(true);
    expect(isLandoExecutableName("C:\\lando\\LANDO4.EXE", "win32")).toBe(true);
    expect(isLandoExecutableName("C:\\lando\\lando4", "win32")).toBe(false);
    expect(isLandoExecutableName("C:\\lando\\lando.exe", "win32")).toBe(true);
  });
});

describe("resolveOwnedExecutable", () => {
  test.each(["lando", "lando4"])(
    "resolves recorded %s when the record proves ownership",
    async (executableName) => {
      const fixture = await seed({ executableName });
      const owned = await Effect.runPromise(
        resolveOwnedExecutable({ recordFile: fixture.recordFile, platform: "linux" }),
      );
      expect(owned.path).toBe(fixture.executablePath);
      expect(owned.sha256).toBe(sha256(fixture.bytes));
      expect(owned.size).toBe(Buffer.byteLength(fixture.bytes));
      expect(owned.record.data.executable.channel).toBe("stable");
    },
  );

  test("refuses when no install record exists", async () => {
    const root = await makeRoot();
    const error = await refusal(
      resolveOwnedExecutable({ recordFile: join(root, "install", "record.json"), platform: "linux" }),
    );
    expect(error._tag).toBe("InstallOwnershipError");
    expect(error.reason).toBe("no-record");
    expect(error.remediation.length).toBeGreaterThan(0);
  });

  test("refuses a record that is not valid version 1 JSON", async () => {
    const fixture = await seed();
    await writeFile(fixture.recordFile, "{not json");
    expect(
      (await refusal(resolveOwnedExecutable({ recordFile: fixture.recordFile, platform: "linux" }))).reason,
    ).toBe("record-invalid");
  });

  test("refuses a record whose executable entry names a foreign basename", async () => {
    const fixture = await seed({ executableName: "other-cli" });
    const error = await refusal(
      resolveOwnedExecutable({ recordFile: fixture.recordFile, platform: "linux" }),
    );
    expect(error.reason).toBe("foreign-basename");
    expect(error.destination).toBe(fixture.executablePath);
    expect(await readFile(fixture.executablePath, "utf8")).toBe(fixture.bytes);
  });

  test("refuses when the recorded executable digest drifted", async () => {
    const fixture = await seed();
    await writeFile(fixture.executablePath, "tampered-binary-of-the-same-length!");
    expect(
      (await refusal(resolveOwnedExecutable({ recordFile: fixture.recordFile, platform: "linux" }))).reason,
    ).toBe("digest-mismatch");
  });

  test("refuses when the recorded size no longer matches", async () => {
    const fixture = await seed();
    await writeFile(
      fixture.recordFile,
      (await readFile(fixture.recordFile, "utf8")).replace(/"size":\s*\d+/u, '"size": 999999'),
    );
    expect(
      (await refusal(resolveOwnedExecutable({ recordFile: fixture.recordFile, platform: "linux" }))).reason,
    ).toBe("size-mismatch");
  });

  test("refuses a symlinked destination", async () => {
    const fixture = await seed({ writeExecutable: false });
    const real = join(fixture.root, "bin", "real-binary");
    await writeFile(real, fixture.bytes);
    await symlink(real, fixture.executablePath);
    expect(
      (await refusal(resolveOwnedExecutable({ recordFile: fixture.recordFile, platform: "linux" }))).reason,
    ).toBe("not-regular-file");
  });

  test("refuses when the recorded executable is missing", async () => {
    const fixture = await seed({ writeExecutable: false });
    expect(
      (await refusal(resolveOwnedExecutable({ recordFile: fixture.recordFile, platform: "linux" }))).reason,
    ).toBe("destination-unreadable");
  });

  test("refuses a destination that is not the recorded path", async () => {
    const fixture = await seed();
    const error = await refusal(
      resolveOwnedExecutable({
        recordFile: fixture.recordFile,
        platform: "linux",
        destination: join(fixture.root, "bin", "other-cli"),
      }),
    );
    expect(error.reason).toBe("path-mismatch");
  });

  test("accepts a destination that resolves to the recorded path", async () => {
    const fixture = await seed();
    const owned = await Effect.runPromise(
      resolveOwnedExecutable({
        recordFile: fixture.recordFile,
        platform: "linux",
        destination: join(fixture.root, "bin", ".", "lando"),
      }),
    );
    expect(owned.path).toBe(fixture.executablePath);
  });
});

describe("pending install candidate (#2090)", () => {
  const candidateBytes = "the-candidate-binary";
  const candidate = {
    sha256: sha256(candidateBytes),
    size: Buffer.byteLength(candidateBytes),
    releaseVersion: "4.3.0",
  };
  const readRecord = async (recordFile: string) =>
    Effect.runPromise(decodeInstallRecord(await readFile(recordFile, "utf8"), recordFile));

  const begin = async (fixture: Seed) => {
    const owned = await Effect.runPromise(
      resolveOwnedExecutable({ recordFile: fixture.recordFile, platform: "linux" }),
    );
    const replacement = await Effect.runPromise(
      recordPendingInstallCandidate(fixture.recordFile, owned, candidate),
    );
    return { owned, replacement };
  };

  test("refresh promotes the candidate without changing install metadata", async () => {
    const fixture = await seed();
    const { owned, replacement } = await begin(fixture);
    await writeFile(fixture.executablePath, candidateBytes);
    await Effect.runPromise(refreshInstallRecord(replacement, candidate));
    const refreshed = await Effect.runPromise(
      resolveOwnedExecutable({ recordFile: fixture.recordFile, platform: "linux" }),
    );
    expect(refreshed.record.data.executable).toEqual({ ...owned.record.data.executable, ...candidate });
    expect(refreshed.record.data.shellProfiles).toEqual(owned.record.data.shellProfiles);
    expect((await Bun.file(fixture.recordFile).stat()).mode & 0o777).toBe(0o600);
  });

  test("clearing drops the candidate only while another binary is installed", async () => {
    const fixture = await seed();
    const { replacement } = await begin(fixture);
    // The candidate landed: clearing must keep its only ownership proof.
    await writeFile(fixture.executablePath, candidateBytes);
    await Effect.runPromise(clearPendingInstallCandidate(replacement));
    expect((await readRecord(fixture.recordFile)).data.executable.pending).toEqual(candidate);
    // Rollback restored the previous binary: the candidate is dropped.
    await writeFile(fixture.executablePath, fixture.bytes);
    await Effect.runPromise(clearPendingInstallCandidate(replacement));
    expect((await readRecord(fixture.recordFile)).data.executable.pending).toBeUndefined();
  });

  test("clearing never drops a different candidate", async () => {
    const fixture = await seed();
    const { replacement } = await begin(fixture);
    await Effect.runPromise(
      clearPendingInstallCandidate({
        ...replacement,
        candidate: { ...candidate, releaseVersion: "4.4.0" },
      }),
    );
    expect((await readRecord(fixture.recordFile)).data.executable.pending).toEqual(candidate);
  });

  test.each([
    { changed: "missing", reason: "no-record" },
    { changed: "invalid", reason: "record-invalid" },
    { changed: "different path", reason: "path-mismatch" },
  ])(
    "rewrites refuse a $changed record rather than recreating it from stale data",
    async ({ changed, reason }) => {
      const fixture = await seed();
      const { owned, replacement } = await begin(fixture);
      const { recordFile } = fixture;
      const other = JSON.stringify({
        ...owned.record,
        data: {
          ...owned.record.data,
          executable: {
            ...owned.record.data.executable,
            path: join(fixture.root, "other", "lando"),
            pending: candidate,
          },
        },
      });
      const saved = changed === "invalid" ? "{broken" : other;
      if (changed === "missing") await rm(recordFile);
      else await writeFile(recordFile, saved);

      expect((await refusal(recordPendingInstallCandidate(recordFile, owned, candidate))).reason).toBe(
        reason,
      );
      expect((await refusal(refreshInstallRecord(replacement, candidate))).reason).toBe(reason);
      if (changed === "missing") expect(await Bun.file(recordFile).exists()).toBe(false);
      else expect(await readFile(recordFile, "utf8")).toBe(saved);
    },
  );
});
