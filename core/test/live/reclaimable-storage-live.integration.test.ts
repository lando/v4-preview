import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Schema } from "effect";
import { isScannerLiveEligible } from "./scanner-live-fixture.ts";

const binary = resolve(process.env.LANDO_SCENARIO_E2E_BINARY ?? join(import.meta.dir, "../../dist/lando"));
const prerequisite =
  process.platform !== "linux"
    ? "Private managed runtime storage reclaim is Linux-only."
    : !isScannerLiveEligible()
      ? "Set LANDO_TEST_PODMAN_SOCKET to the answering managed socket and preserve that installation's LANDO_USER_* roots."
      : Bun.which(binary) === null
        ? `Build the compiled CLI or set LANDO_SCENARIO_E2E_BINARY; missing ${binary}.`
        : Bun.which("curl") === null
          ? "Install curl in the live-test environment."
          : undefined;

interface Roots {
  readonly data: string;
  readonly conf: string;
  readonly cache: string;
}

const GcItem = Schema.Struct({
  kind: Schema.String,
  id: Schema.String,
  name: Schema.String,
  parent: Schema.optionalKey(Schema.String),
  sizeBytes: Schema.optionalKey(Schema.Number),
});
const GcRow = Schema.Struct({
  provider: Schema.String,
  engine: Schema.Struct({ fingerprint: Schema.String, endpoint: Schema.String }),
  items: Schema.Array(GcItem),
  totalBytes: Schema.optionalKey(Schema.Number),
  sizesPartial: Schema.optionalKey(Schema.Boolean),
  reportOnlyVolumes: Schema.Array(Schema.String),
  approval: Schema.optionalKey(Schema.String),
  approveCommand: Schema.optionalKey(Schema.String),
});
const GcEnvelope = Schema.fromJsonString(
  Schema.Struct({
    ok: Schema.Boolean,
    result: Schema.Struct({
      runtimeStorage: Schema.Array(GcRow),
      runtimeStorageScans: Schema.Array(
        Schema.Struct({
          provider: Schema.String,
          status: Schema.String,
          reason: Schema.optionalKey(Schema.String),
        }),
      ),
      runtimeStorageOutcomes: Schema.Array(
        Schema.Struct({
          provider: Schema.String,
          approval: Schema.String,
          outcomes: Schema.Array(
            Schema.Struct({
              kind: Schema.String,
              id: Schema.String,
              outcome: Schema.String,
            }),
          ),
          reason: Schema.optionalKey(Schema.String),
        }),
      ),
      unmatchedApprovals: Schema.optionalKey(Schema.Array(Schema.String)),
    }),
  }),
);
const ImageRow = Schema.Struct({
  Id: Schema.String,
  Dangling: Schema.optionalKey(Schema.Boolean),
});
const VolumeRow = Schema.Struct({
  Name: Schema.String,
  Anonymous: Schema.optionalKey(Schema.Boolean),
});
const VolumeList = Schema.Union([
  Schema.Array(VolumeRow),
  Schema.Struct({ Volumes: Schema.Array(VolumeRow) }),
]);

const pathEnv = { PATH: process.env.PATH ?? "/usr/bin:/bin" };

const spawnText = async (
  argv: readonly string[],
  cwd: string,
  env: Record<string, string>,
  timeout: number,
) => {
  const proc = Bun.spawn([...argv], {
    cwd,
    env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout,
    killSignal: "SIGKILL",
  });
  const [exitCode, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  return { exitCode, stdout, stderr };
};

// Embedded Bun uses BUN_BE_BUN=1; compiled CLI children must dispatch Lando instead.
const cliEnv = (roots: Roots): Record<string, string> => ({
  ...Object.fromEntries(
    Object.entries(process.env).flatMap(([key, value]) =>
      key === "BUN_BE_BUN" || value === undefined ? [] : [[key, value]],
    ),
  ),
  LANDO_USER_DATA_ROOT: roots.data,
  LANDO_USER_CONF_ROOT: roots.conf,
  LANDO_USER_CACHE_ROOT: roots.cache,
  LANDO_PROVIDER: "lando",
});

const lando = async (
  roots: Roots,
  cwd: string,
  args: readonly string[],
  { timeout = 120_000, exitCode = 0 } = {},
) => {
  const result = await spawnText([binary, ...args, "--format=json"], cwd, cliEnv(roots), timeout);
  expect(result.exitCode, JSON.stringify({ args, ...result })).toBe(exitCode);
  return result.stdout.trim().split("\n").at(-1) ?? "";
};

const bareId = (id: string): string => id.replace(/^sha256:/u, "");

const runPodman = async (
  podman: string,
  socket: string,
  cwd: string,
  args: readonly string[],
  timeout = 120_000,
) => {
  const result = await spawnText(
    [podman, "--remote", ...args],
    cwd,
    { ...pathEnv, CONTAINER_HOST: `unix://${socket}` },
    timeout,
  );
  return result;
};

const podman = async (
  executable: string,
  socket: string,
  cwd: string,
  args: readonly string[],
): Promise<string> => {
  const result = await runPodman(executable, socket, cwd, args);
  expect(result.exitCode, JSON.stringify({ args, ...result })).toBe(0);
  return result.stdout.trim();
};

const apiGet = async <A, I>(
  schema: Schema.Codec<A, I>,
  socket: string,
  cwd: string,
  path: string,
): Promise<A> => {
  const result = await spawnText(
    ["curl", "--silent", "--fail", "--max-time", "30", "--unix-socket", socket, `http://d/v6.0.0${path}`],
    cwd,
    pathEnv,
    40_000,
  );
  expect(result.exitCode, JSON.stringify({ path, ...result })).toBe(0);
  return Schema.decodeUnknownSync(Schema.fromJsonString(schema))(result.stdout);
};

test.skipIf(prerequisite !== undefined && process.env.LANDO_GUIDE_E2E !== "1")(
  "apps:gc reclaims only approved private runtime storage and keeps report-only volumes and manifest references",
  async () => {
    if (prerequisite !== undefined) throw new Error(prerequisite);
    const scratch = await mkdtemp(join(tmpdir(), "ldr-reclaim-"));
    const roots: Roots = {
      data: join(scratch, "data"),
      conf: join(scratch, "conf"),
      cache: join(scratch, "cache"),
    };
    const suffix = crypto.randomUUID().slice(0, 8);
    try {
      await mkdir(scratch, { recursive: true });
      await lando(
        roots,
        scratch,
        ["setup", "--yes", "--skip-install-ca", "--skip-shell-integration", "--skip-file-sync"],
        { timeout: 600_000 },
      );
      const podmanBin = join(roots.data, "runtime", "bin", "podman");
      const socket = join(roots.data, "runtime", "run", "podman.sock");

      const buildDir = join(scratch, "images");
      const parentDir = join(buildDir, "parent");
      const leafDir = join(buildDir, "leaf");
      const memberDir = join(buildDir, "member");
      const taggedDir = join(buildDir, "tagged");
      const parentTag = `chain-parent-${suffix}`;
      const leafTag = `chain-leaf-${suffix}`;
      const memberTag = `manifest-member-${suffix}`;
      const taggedTag = `tagged-survivor-${suffix}`;
      const manifestName = `manifest-list-${suffix}`;
      await mkdir(parentDir, { recursive: true });
      await mkdir(leafDir, { recursive: true });
      await mkdir(memberDir, { recursive: true });
      await mkdir(taggedDir, { recursive: true });
      await writeFile(join(parentDir, "payload"), "parent\n");
      await writeFile(join(parentDir, "Dockerfile"), "FROM scratch\nCOPY payload /parent\n");
      await writeFile(join(leafDir, "payload"), "leaf\n");
      await writeFile(join(leafDir, "Dockerfile"), `FROM ${parentTag}\nCOPY payload /leaf\n`);
      await writeFile(join(memberDir, "payload"), "member\n");
      await writeFile(join(memberDir, "Dockerfile"), "FROM scratch\nCOPY payload /member\n");
      await writeFile(join(taggedDir, "payload"), "tagged\n");
      await writeFile(join(taggedDir, "Dockerfile"), "FROM scratch\nCOPY payload /tagged\n");
      await podman(podmanBin, socket, scratch, ["build", "-t", parentTag, parentDir]);
      await podman(podmanBin, socket, scratch, ["build", "-t", leafTag, leafDir]);
      await podman(podmanBin, socket, scratch, ["build", "-t", memberTag, memberDir]);
      await podman(podmanBin, socket, scratch, ["build", "-t", taggedTag, taggedDir]);
      const parentId = await podman(podmanBin, socket, scratch, [
        "image",
        "inspect",
        "--format",
        "{{.Id}}",
        parentTag,
      ]);
      const leafId = await podman(podmanBin, socket, scratch, [
        "image",
        "inspect",
        "--format",
        "{{.Id}}",
        leafTag,
      ]);
      const memberId = await podman(podmanBin, socket, scratch, [
        "image",
        "inspect",
        "--format",
        "{{.Id}}",
        memberTag,
      ]);
      const taggedId = await podman(podmanBin, socket, scratch, [
        "image",
        "inspect",
        "--format",
        "{{.Id}}",
        taggedTag,
      ]);

      await podman(podmanBin, socket, scratch, ["manifest", "create", manifestName, memberTag]);
      await podman(podmanBin, socket, scratch, ["untag", memberTag]);
      await podman(podmanBin, socket, scratch, ["untag", leafTag]);
      await podman(podmanBin, socket, scratch, ["untag", parentTag]);

      const anonymousHolder = `anon-holder-${suffix}`;
      await podman(podmanBin, socket, scratch, [
        "create",
        "--name",
        anonymousHolder,
        "--volume",
        `/anon-${suffix}`,
        leafId,
      ]);
      await podman(podmanBin, socket, scratch, ["rm", "--force", "--time", "0", anonymousHolder]);
      const namedVolume = `named-report-only-${suffix}`;
      await podman(podmanBin, socket, scratch, ["volume", "create", namedVolume]);

      const allImages = await apiGet(Schema.Array(ImageRow), socket, scratch, "/images/json?all=true");
      const memberRow = allImages.find((row) => bareId(row.Id) === bareId(memberId));
      if (memberRow === undefined) throw new Error(`Untagged manifest member ${memberId} was not listed`);
      if (memberRow.Dangling === true) {
        throw new Error(
          `D14 premise is false: the bundled Podman reports manifest-list member ${memberId} as Dangling.`,
        );
      }

      const danglingVolumePath = `/libpod/volumes/json?filters=${encodeURIComponent(JSON.stringify({ dangling: ["true"] }))}`;
      const listedVolumes = await apiGet(VolumeList, socket, scratch, danglingVolumePath);
      const danglingVolumes: readonly (typeof VolumeRow.Type)[] =
        "Volumes" in listedVolumes ? listedVolumes.Volumes : listedVolumes;
      const anonymousRows = danglingVolumes.filter((row) => row.Anonymous === true);
      expect(anonymousRows).toHaveLength(1);
      const anonymousVolume = anonymousRows[0]?.Name;
      if (anonymousVolume === undefined) throw new Error("Expected one dangling anonymous volume");
      expect(danglingVolumes.some((row) => row.Name === namedVolume)).toBe(true);

      const listed = Schema.decodeUnknownSync(GcEnvelope)(await lando(roots, scratch, ["apps:gc"]));
      const row = listed.result.runtimeStorage.find((candidate) => candidate.provider === "lando");
      if (row === undefined) throw new Error("Expected a private runtime storage row for lando");
      const itemIds = row.items.map((item) => `${item.kind}:${item.id}`);
      expect(itemIds).toContain(`anonymous-volume:${anonymousVolume}`);
      expect(itemIds).toContain(`untagged-image:${bareId(leafId)}`);
      expect(itemIds).toContain(`untagged-image:${bareId(parentId)}`);
      expect(itemIds).not.toContain(`anonymous-volume:${namedVolume}`);
      expect(itemIds).not.toContain(`untagged-image:${bareId(memberId)}`);
      expect(itemIds).not.toContain(`untagged-image:${bareId(taggedId)}`);
      expect(row.reportOnlyVolumes).toContain(namedVolume);
      expect(row.approval).toMatch(/^v1:[0-9a-f]{32}$/u);
      const approval = row.approval;
      if (approval === undefined) throw new Error("Expected a private runtime storage approval token");

      const missing = Schema.decodeUnknownSync(GcEnvelope)(
        await lando(roots, scratch, ["apps:gc", "--prune", "--yes"], { timeout: 300_000 }),
      );
      expect(missing.result.runtimeStorageOutcomes).toEqual([]);
      expect((await runPodman(podmanBin, socket, scratch, ["image", "exists", leafId])).exitCode).toBe(0);
      expect((await runPodman(podmanBin, socket, scratch, ["image", "exists", parentId])).exitCode).toBe(0);
      expect(
        (await runPodman(podmanBin, socket, scratch, ["volume", "exists", anonymousVolume])).exitCode,
      ).toBe(0);

      const staleHolder = `stale-holder-${suffix}`;
      await podman(podmanBin, socket, scratch, [
        "create",
        "--name",
        staleHolder,
        "--volume",
        `/stale-${suffix}`,
        taggedId,
      ]);
      await podman(podmanBin, socket, scratch, ["rm", "--force", "--time", "0", staleHolder]);
      const staleVolumes = await apiGet(VolumeList, socket, scratch, danglingVolumePath);
      const staleRows = "Volumes" in staleVolumes ? staleVolumes.Volumes : staleVolumes;
      const staleVolume = staleRows.find(
        (candidate) => candidate.Anonymous === true && candidate.Name !== anonymousVolume,
      )?.Name;
      if (staleVolume === undefined) throw new Error("Expected a new dangling anonymous volume");

      const stale = Schema.decodeUnknownSync(GcEnvelope)(
        await lando(roots, scratch, ["apps:gc", "--prune", "--approve", approval], {
          timeout: 300_000,
          exitCode: 1,
        }),
      );
      expect(stale.result.runtimeStorageOutcomes).toEqual([]);
      expect(stale.result.unmatchedApprovals).toContain(approval);
      expect((await runPodman(podmanBin, socket, scratch, ["image", "exists", leafId])).exitCode).toBe(0);
      expect((await runPodman(podmanBin, socket, scratch, ["image", "exists", parentId])).exitCode).toBe(0);
      expect(
        (await runPodman(podmanBin, socket, scratch, ["volume", "exists", anonymousVolume])).exitCode,
      ).toBe(0);
      expect((await runPodman(podmanBin, socket, scratch, ["volume", "exists", staleVolume])).exitCode).toBe(
        0,
      );

      const refreshed = Schema.decodeUnknownSync(GcEnvelope)(await lando(roots, scratch, ["apps:gc"]));
      const refreshedRow = refreshed.result.runtimeStorage.find(
        (candidate) => candidate.provider === "lando",
      );
      const freshApproval = refreshedRow?.approval;
      if (freshApproval === undefined || freshApproval === approval) {
        throw new Error("Expected a refreshed private runtime storage approval token");
      }
      expect(refreshedRow?.items.map((item) => `${item.kind}:${item.id}`)).toContain(
        `anonymous-volume:${staleVolume}`,
      );

      const pruned = Schema.decodeUnknownSync(GcEnvelope)(
        await lando(roots, scratch, ["apps:gc", "--prune", "--approve", freshApproval], { timeout: 300_000 }),
      );
      expect(
        pruned.result.runtimeStorageOutcomes.find((outcome) => outcome.approval === freshApproval)?.outcomes,
      ).toEqual(
        expect.arrayContaining([
          { kind: "anonymous-volume", id: anonymousVolume, outcome: "removed" },
          { kind: "anonymous-volume", id: staleVolume, outcome: "removed" },
          { kind: "untagged-image", id: bareId(leafId), outcome: "removed" },
          { kind: "untagged-image", id: bareId(parentId), outcome: "removed" },
        ]),
      );

      expect((await runPodman(podmanBin, socket, scratch, ["image", "exists", leafId])).exitCode).not.toBe(0);
      expect((await runPodman(podmanBin, socket, scratch, ["image", "exists", parentId])).exitCode).not.toBe(
        0,
      );
      expect(
        (await runPodman(podmanBin, socket, scratch, ["volume", "exists", anonymousVolume])).exitCode,
      ).not.toBe(0);
      expect(
        (await runPodman(podmanBin, socket, scratch, ["volume", "exists", staleVolume])).exitCode,
      ).not.toBe(0);
      expect((await runPodman(podmanBin, socket, scratch, ["image", "exists", memberId])).exitCode).toBe(0);
      expect((await runPodman(podmanBin, socket, scratch, ["image", "exists", taggedId])).exitCode).toBe(0);
      expect(
        (await runPodman(podmanBin, socket, scratch, ["manifest", "exists", manifestName])).exitCode,
      ).toBe(0);
      expect((await runPodman(podmanBin, socket, scratch, ["volume", "exists", namedVolume])).exitCode).toBe(
        0,
      );

      const after = Schema.decodeUnknownSync(GcEnvelope)(await lando(roots, scratch, ["apps:gc"]));
      const remaining = after.result.runtimeStorage.find((candidate) => candidate.provider === "lando");
      expect(remaining?.items.map((item) => item.id)).not.toContain(bareId(leafId));
      expect(remaining?.items.map((item) => item.id)).not.toContain(bareId(parentId));
      expect(remaining?.items.map((item) => item.id)).not.toContain(bareId(taggedId));
      expect(remaining?.items.map((item) => item.id)).not.toContain(anonymousVolume);
      expect(remaining?.items.map((item) => item.id)).not.toContain(staleVolume);
      expect(remaining?.reportOnlyVolumes).toContain(namedVolume);
    } finally {
      let purgeFailed = false;
      if (existsSync(roots.data)) {
        const poweroff = await spawnText(
          [binary, "poweroff", "--yes", "--format=json"],
          scratch,
          cliEnv(roots),
          300_000,
        );
        if (poweroff.exitCode !== 0)
          console.error(
            `reclaimable-storage cleanup poweroff failed (exit ${poweroff.exitCode});`,
            poweroff.stderr || poweroff.stdout,
          );
        const purge = await spawnText(
          [binary, "uninstall", "--yes", "--purge", "--format=json"],
          scratch,
          cliEnv(roots),
          300_000,
        );
        if (purge.exitCode !== 0) {
          purgeFailed = true;
          console.error(
            `reclaimable-storage cleanup purge failed (exit ${purge.exitCode}); ${scratch} kept:`,
            purge.stderr || purge.stdout,
          );
        }
      }
      if (!purgeFailed && !existsSync(roots.data)) {
        await rm(scratch, { recursive: true, force: true });
        expect(existsSync(scratch)).toBe(false);
      }
    }
  },
  1_800_000,
);
