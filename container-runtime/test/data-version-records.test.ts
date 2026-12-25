import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dataHelperImage } from "@lando/container-runtime/data-plane";
import {
  decodeOfflineVersionRecords,
  decodeVersionRecords,
  measureVolume,
  offlineVersionRecordCommand,
  prepareSnapshotHelper,
  readOfflineVersion,
  versionRecordCommand,
} from "@lando/container-runtime/data-version-records";
import { ProviderInternalError, ProviderUnavailableError } from "@lando/sdk/errors";
import { PortablePath, ProviderId, type ServiceDataVersion } from "@lando/sdk/schema";
import { TestRuntimeProvider, makeAppPlanFixture } from "@lando/sdk/test";
import { Effect } from "effect";

const MYSQL_HEADER_BYTES = {
  "8.0": Uint8Array.from([
    40, 232, 170, 240, 0, 0, 0, 0, 0, 1, 56, 174, 0, 0, 0, 1, 0, 0, 0, 0, 1, 194, 187, 209, 0, 8, 0, 0, 0, 0,
    0, 0, 0, 0, 255, 255, 255, 254, 9, 9, 9,
  ]),
  "8.4": Uint8Array.from([
    183, 144, 8, 88, 0, 0, 0, 0, 0, 1, 58, 29, 0, 0, 0, 1, 0, 0, 0, 0, 2, 235, 127, 233, 0, 8, 0, 0, 0, 0, 0,
    0, 0, 0, 255, 255, 255, 254, 9, 9, 9,
  ]),
  "9.7": Uint8Array.from([
    54, 10, 203, 189, 0, 0, 0, 0, 0, 1, 98, 80, 0, 0, 0, 1, 0, 0, 0, 0, 4, 11, 84, 150, 0, 8, 0, 0, 0, 0, 0,
    0, 0, 0, 255, 255, 255, 254, 9, 9, 9,
  ]),
} as const;

const tempDirs: string[] = [];

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

const makeTempDir = async (): Promise<string> => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "lando-data-version-")));
  tempDirs.push(dir);
  return dir;
};

const mysqlContractAt = (root: string): ServiceDataVersion => ({
  target: PortablePath.make(root),
  label: "MySQL",
  series: {
    depth: 2,
    upgrade: "in-place",
    records: [
      {
        path: PortablePath.make(`${root}/mysql_upgrade_history`),
        pattern: String.raw`"version"\s*:\s*"(\d+\.\d+\.\d+)"`,
      },
      {
        path: PortablePath.make(`${root}/mysql.ibd`),
        format: "innodb-dictionary-header",
      },
    ],
  },
  refusals: [],
});

const runShell = (command: readonly string[]) => {
  const proc = Bun.spawnSync([...command], { stdout: "pipe", stderr: "pipe" });
  return {
    exitCode: proc.exitCode ?? -1,
    stdout: proc.stdout.toString(),
    stderr: proc.stderr.toString(),
  };
};

describe("offlineVersionRecordCommand (real host sh)", () => {
  test.each(["8.0", "8.4", "9.7"] as const)(
    "reads real MySQL %s mysql.ibd header bytes without mysql_upgrade_history",
    async (series) => {
      const root = await makeTempDir();
      await writeFile(join(root, "mysql.ibd"), MYSQL_HEADER_BYTES[series]);
      const contract = mysqlContractAt(root);
      const records = contract.series?.records ?? [];

      const exec = runShell(offlineVersionRecordCommand(records, root));
      expect(decodeOfflineVersionRecords(exec, records, contract)).toEqual({
        kind: "verified",
        version: series,
      });

      const runningExec = runShell(versionRecordCommand(records));
      expect(decodeVersionRecords(runningExec, records, contract)).toEqual({
        kind: "verified",
        version: series,
      });
    },
  );

  test("returns floor when mysql.ibd is older than mysql_upgrade_history", async () => {
    const root = await makeTempDir();
    await writeFile(join(root, "mysql.ibd"), MYSQL_HEADER_BYTES["8.0"]);
    await writeFile(join(root, "mysql_upgrade_history"), '{"version":"8.4.13"}\n');
    const contract = mysqlContractAt(root);
    const records = contract.series?.records ?? [];

    const exec = runShell(offlineVersionRecordCommand(records, root));
    expect(decodeOfflineVersionRecords(exec, records, contract)).toEqual({
      kind: "floor",
      version: "8.4",
    });
  });

  test("reads mysql_upgrade_history when mysql.ibd is absent", async () => {
    const root = await makeTempDir();
    await writeFile(join(root, "mysql_upgrade_history"), '{"version":"8.4.13"}\n');
    const contract = mysqlContractAt(root);
    const records = contract.series?.records ?? [];

    const exec = runShell(offlineVersionRecordCommand(records, root));
    expect(decodeOfflineVersionRecords(exec, records, contract)).toEqual({
      kind: "verified",
      version: "8.4",
    });
  });

  test("reports empty for an empty directory and for one holding only reserved names and lost+found", async () => {
    const emptyDir = await makeTempDir();
    const contract = mysqlContractAt(emptyDir);
    const records = contract.series?.records ?? [];
    expect(
      decodeOfflineVersionRecords(
        runShell(offlineVersionRecordCommand(records, emptyDir)),
        records,
        contract,
      ),
    ).toEqual({
      kind: "empty",
    });

    await writeFile(join(emptyDir, ".lando-volume-witness.json"), "{}");
    await mkdir(join(emptyDir, ".lando-witness-stage-1"));
    await mkdir(join(emptyDir, ".lando-import-1"));
    await mkdir(join(emptyDir, "lost+found"));
    expect(
      decodeOfflineVersionRecords(
        runShell(offlineVersionRecordCommand(records, emptyDir)),
        records,
        contract,
      ),
    ).toEqual({
      kind: "empty",
    });
  });

  test("reads a valid record when only an uncommitted .lando-import-* directory sits beside it", async () => {
    const root = await makeTempDir();
    await mkdir(join(root, ".lando-import-abc"));
    await writeFile(join(root, "mysql.ibd"), MYSQL_HEADER_BYTES["8.4"]);
    const contract = mysqlContractAt(root);
    const records = contract.series?.records ?? [];

    expect(
      decodeOfflineVersionRecords(runShell(offlineVersionRecordCommand(records, root)), records, contract),
    ).toEqual({
      kind: "verified",
      version: "8.4",
    });
  });

  test.each([".lando-replaced-abc", ".lando-installing-abc"])(
    "reports unavailable when interrupted publication marker %s is present beside a valid record",
    async (marker) => {
      const root = await makeTempDir();
      await writeFile(join(root, "mysql.ibd"), MYSQL_HEADER_BYTES["8.4"]);
      await mkdir(join(root, marker));
      const contract = mysqlContractAt(root);
      const records = contract.series?.records ?? [];

      expect(
        decodeOfflineVersionRecords(runShell(offlineVersionRecordCommand(records, root)), records, contract),
      ).toMatchObject({ kind: "unavailable", interrupted: true });
    },
  );

  test("reports unavailable for a populated volume without any version record", async () => {
    const root = await makeTempDir();
    await writeFile(join(root, "ibdata1"), "data");
    const contract = mysqlContractAt(root);
    const records = contract.series?.records ?? [];

    expect(
      decodeOfflineVersionRecords(runShell(offlineVersionRecordCommand(records, root)), records, contract),
    ).toMatchObject({ kind: "unavailable" });
  });

  test("rejects symlinked record files and symlinked volume roots", async () => {
    const root = await makeTempDir();
    const outside = await makeTempDir();
    await writeFile(join(outside, "mysql.ibd"), MYSQL_HEADER_BYTES["8.4"]);
    await symlink(join(outside, "mysql.ibd"), join(root, "mysql.ibd"));
    const contract = mysqlContractAt(root);
    const records = contract.series?.records ?? [];

    expect(
      decodeOfflineVersionRecords(runShell(offlineVersionRecordCommand(records, root)), records, contract),
    ).toMatchObject({ kind: "unavailable" });

    const linkRoot = join(outside, "linked-root");
    await symlink(outside, linkRoot);
    const linkedContract = mysqlContractAt(linkRoot);
    expect(
      decodeOfflineVersionRecords(
        runShell(offlineVersionRecordCommand(linkedContract.series?.records ?? [], linkRoot)),
        linkedContract.series?.records ?? [],
        linkedContract,
      ),
    ).toMatchObject({ kind: "unavailable" });
  });

  test("rejects an oversized text record (> 4 KiB)", async () => {
    const root = await makeTempDir();
    await writeFile(join(root, "mysql_upgrade_history"), `${" ".repeat(4096)}{"version":"8.4.13"}`);
    const contract = mysqlContractAt(root);
    const records = contract.series?.records ?? [];

    expect(
      decodeOfflineVersionRecords(runShell(offlineVersionRecordCommand(records, root)), records, contract),
    ).toMatchObject({ kind: "unavailable" });
  });

  test("does not trust mysql.ibd alone when mysql_upgrade_history is too large to read", async () => {
    const root = await makeTempDir();
    await writeFile(join(root, "mysql.ibd"), MYSQL_HEADER_BYTES["8.0"]);
    await writeFile(join(root, "mysql_upgrade_history"), `${" ".repeat(4096)}{"version":"8.4.13"}`);
    const contract = mysqlContractAt(root);
    const records = contract.series?.records ?? [];

    for (const read of [
      decodeOfflineVersionRecords(runShell(offlineVersionRecordCommand(records, root)), records, contract),
      decodeVersionRecords(runShell(versionRecordCommand(records)), records, contract),
    ])
      expect(read).toEqual({ kind: "unavailable", reason: "its version record could not be read" });
  });

  test.each([
    ["valid 8.0 header", MYSQL_HEADER_BYTES["8.0"]],
    ["zero page type", new Uint8Array(38)],
  ] as const)(
    "reports unfinished MySQL upgrade when mysql_dd_upgrade_info sits beside mysql.ibd (%s)",
    async (_label, ibdBytes) => {
      const root = await makeTempDir();
      await writeFile(join(root, "mysql.ibd"), ibdBytes);
      await writeFile(join(root, "mysql_dd_upgrade_info"), '{"stage":"dd_upgrade"}');
      const contract = mysqlContractAt(root);
      const records = contract.series?.records ?? [];

      const offline = decodeOfflineVersionRecords(
        runShell(offlineVersionRecordCommand(records, root)),
        records,
        contract,
      );
      const running = decodeVersionRecords(runShell(versionRecordCommand(records)), records, contract);
      for (const read of [offline, running])
        expect(read).toEqual({
          kind: "unavailable",
          reason: expect.stringMatching(/earlier MySQL upgrade did not finish/iu),
        });
    },
  );
});

describe("readOfflineVersion", () => {
  test("mounts read-only and returns unavailable when a record is outside the mount or the helper fails", async () => {
    const plan = makeAppPlanFixture({});
    const target = PortablePath.make("/var/lib/mysql");
    const mount = { type: "volume" as const, store: "db-data", target, readOnly: false };
    const outsideContract: ServiceDataVersion = {
      target,
      label: "MySQL",
      series: {
        depth: 2,
        upgrade: "in-place",
        records: [{ path: PortablePath.make("/etc/mysql.ibd"), format: "innodb-dictionary-header" }],
      },
      refusals: [],
    };
    const outside = await Effect.runPromise(
      readOfflineVersion({
        provider: { run: () => Effect.die("must not run") },
        plan,
        mount,
        contract: outsideContract,
      }),
    );
    expect(outside).toMatchObject({ kind: "unavailable" });

    const contract = mysqlContractAt(target);
    let sawReadOnly = false;
    const failed = await Effect.runPromise(
      readOfflineVersion({
        provider: {
          run: (spec) => {
            sawReadOnly = spec.mounts?.[0]?.readOnly === true;
            return Effect.fail(
              new ProviderUnavailableError({
                providerId: plan.provider,
                operation: "run",
                message: "helper failed",
                remediation: "retry",
              }),
            );
          },
        },
        plan,
        mount,
        contract,
      }),
    );
    expect(sawReadOnly).toBe(true);
    expect(failed).toEqual({ kind: "unavailable", reason: "the storage helper failed" });
  });
});

describe("prepareSnapshotHelper", () => {
  const providerId = ProviderId.make("lando");

  test("accepts a pulled helper whose digest matches the pin", async () => {
    const result = await Effect.runPromise(
      prepareSnapshotHelper({
        id: providerId,
        capabilities: { ...TestRuntimeProvider.capabilities, artifactPull: true },
        pullArtifact: ({ ref }) => Effect.succeed({ ref, providerId, digest: dataHelperImage.digest }),
      }).pipe(Effect.result),
    );
    expect(result._tag).toBe("Success");
  });

  test.each([
    ["mismatched digest", `sha256:${"0".repeat(64)}`],
    ["missing digest", undefined],
  ] as const)("fails closed on %s", async (_label, digest) => {
    const result = await Effect.runPromise(
      prepareSnapshotHelper({
        id: providerId,
        capabilities: { ...TestRuntimeProvider.capabilities, artifactPull: true },
        pullArtifact: ({ ref }) =>
          Effect.succeed({ ref, providerId, ...(digest === undefined ? {} : { digest }) }),
      }).pipe(Effect.result),
    );
    expect(result._tag).toBe("Failure");
    if (result._tag === "Failure") {
      expect(result.failure).toBeInstanceOf(ProviderInternalError);
    }
  });

  test("fails closed when the provider cannot pull, so no digest can be observed", async () => {
    const result = await Effect.runPromise(
      prepareSnapshotHelper({
        id: providerId,
        capabilities: { ...TestRuntimeProvider.capabilities, artifactPull: false },
        pullArtifact: () => Effect.die("must not pull"),
      }).pipe(Effect.result),
    );
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "ProviderCapabilityError", capability: "artifactPull" },
    });
  });
});

test("measures a volume as if the copy a killed move left in it were already gone", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "lando-measure-")));
  tempDirs.push(root);
  const write = async (directory: string, kilobytes: number) => {
    await mkdir(join(root, directory), { recursive: true });
    await writeFile(join(root, directory, "data"), new Uint8Array(kilobytes * 1024).fill(1));
  };
  const measure = () =>
    Effect.runPromise(
      measureVolume({
        plan: makeAppPlanFixture({}),
        mount: { type: "volume", store: "data", target: PortablePath.make(root), readOnly: false },
        provider: {
          run: ({ command }) =>
            Effect.sync(() => {
              // The free space of the host changes while the test runs.
              const df = "df() { echo Filesystem; echo /dev/x 9 9 1000 1% /; }; ";
              const { stdout, exitCode } = Bun.spawnSync([
                "sh",
                "-c",
                `${df}${command[2]}`,
                ...command.slice(3),
              ]);
              return { exitCode: exitCode ?? 1, stdout: stdout.toString(), stderr: "" };
            }),
        },
      }),
    );
  await write("base", 512);
  const clean = await measure();
  expect(clean).toMatchObject({ available: 1000 * 1024 });
  await write(".lando-import-killed", 4096);
  const after = await measure();
  expect(after?.used).toBe(clean?.used ?? 0);
  expect(after?.available).toBeGreaterThanOrEqual((1000 + 4096) * 1024);
});
