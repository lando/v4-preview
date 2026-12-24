import { expect, test } from "bun:test";
import { chmod, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as PluginRegistryLayer from "@lando/engine/plugins/registry";
import * as AppPlannerLayer from "@lando/engine/services/planner";
import { makeLandoPaths } from "@lando/paths";
import { LandofileShape, ServiceName } from "@lando/sdk/schema";
import { PathsService } from "@lando/sdk/services";
import { TestRuntimeProvider, planWithCapabilities } from "@lando/sdk/test";
import { Effect, Layer, Schema } from "effect";
import { compileTestLandofile } from "./support/compiled-landofile.ts";

const planMariadb = async (service: Readonly<Record<string, unknown>>) => {
  const landofile = Schema.decodeUnknownSync(LandofileShape)({
    name: "mariadb-upgrade",
    services: { db: { type: "mariadb", ...service } },
  });
  const plan = await Effect.runPromise(
    planWithCapabilities(compileTestLandofile(landofile), {
      ...TestRuntimeProvider.capabilities,
      artifactBuild: true,
    }).pipe(
      Effect.provide(
        AppPlannerLayer.layer.pipe(Layer.provide(Layer.succeed(PathsService, makeLandoPaths()))),
      ),
      Effect.provide(PluginRegistryLayer.layer),
    ),
  );
  const db = plan.services[ServiceName.make("db")];
  if (db === undefined) throw new Error("db service missing from plan");
  return db;
};

test("keeps an authored MariaDB auto-upgrade opt-out", async () => {
  const plan = await planMariadb({ environment: { MARIADB_AUTO_UPGRADE: "0" } });
  expect(plan.environment.MARIADB_AUTO_UPGRADE).toBe("0");
});

test.each(["mariadb:11.4", "mariadb:10.6", `mariadb@sha256:${"a".repeat(64)}`])(
  "plans the downgrade guard without replacing the entrypoint for %s",
  async (image) => {
    const plan = await planMariadb({ image, port: 4306 });
    expect(plan.command).toEqual(["sh", "-c", expect.any(String), "lando-mariadb", "--port=4306"]);
    expect(plan.entrypoint).toBeUndefined();
  },
);

test.each([{}, { extraArgs: ["--max-connections=10"] }])(
  "keeps the launcher on an official image with its own build steps and %j",
  async (options) => {
    const plan = await planMariadb({ image: "mariadb:10.4.12", build: { artifact: ["true"] }, ...options });
    expect(plan.command?.slice(0, 5)).toEqual([
      "sh",
      "-c",
      expect.any(String),
      "lando-mariadb",
      "--port=3306",
    ]);
  },
);

test.each([
  { service: { type: "mariadb:10.11" }, ref: "mariadb:10.11" },
  { service: { type: "mariadb:11.8" }, ref: "mariadb:11.8" },
  { service: { image: "docker.io/library/mariadb:11.8" }, ref: "docker.io/library/mariadb:11.8" },
])("plans the catalog launcher with extraArgs for $ref", async ({ service, ref }) => {
  const extraArg = "--max-connections=10";
  const plan = await planMariadb({ ...service, extraArgs: [extraArg] });
  expect(plan.artifact).toEqual({ kind: "ref", ref });
  expect(plan.command).toEqual(["sh", "-c", expect.any(String), "lando-mariadb", "--port=3306", extraArg]);
  expect(plan.entrypoint).toBeUndefined();
});

test.each([
  { image: "bitnami/mariadb" },
  { image: "ghcr.io/x/mariadb" },
  { image: "myorg/mariadb" },
  { build: { dockerfile_inline: "FROM mariadb:11.4" } },
])("leaves the image process unchanged but defaults auto-upgrade for %j", async (service) => {
  const plan = await planMariadb(service);
  expect(plan.command).toBeUndefined();
  expect(plan.entrypoint).toBeUndefined();
  expect(plan.environment.MARIADB_AUTO_UPGRADE).toBe("1");
});

test.each(["--port=3307", "-P3307", "--defaults-file=/tmp/my.cnf"])(
  "rejects reserved MariaDB extraArgs token %s",
  async (arg) => {
    await expect(planMariadb({ extraArgs: ["--max-connections=10", arg] })).rejects.toMatchObject({
      _tag: "LandofileValidationError",
      issues: [expect.objectContaining({ path: ["services", "db", "extraArgs", 1] })],
    });
  },
);

test("adds extraArgs to the launcher of an official tag outside the catalog", async () => {
  const [tuned, plain] = await Promise.all([
    planMariadb({ image: "mariadb:10.6", extraArgs: ["--max-connections=10"] }),
    planMariadb({ image: "mariadb:10.6" }),
  ]);
  expect(tuned.command).toEqual([...(plain.command ?? []), "--max-connections=10"]);
});

test("rejects extraArgs for a custom image", async () => {
  await expect(
    planMariadb({ image: "example/mariadb:10.6", extraArgs: ["--max-connections=10"] }),
  ).rejects.toMatchObject({
    _tag: "LandofileValidationError",
    issues: [expect.objectContaining({ path: ["services", "db", "extraArgs"] })],
  });
});

const hostSh = Bun.which("sh");
const hostSed = Bun.which("sed");

test.skipIf(process.platform === "win32" || hostSh === null || hostSed === null).each([
  ["mariadbd", "mariadb_upgrade_info", "11.4.13-MariaDB", "10.11", "11.4", undefined],
  ["mariadbd", "mysql_upgrade_info", "10.11.19-MariaDB", "10.6", "10.11", undefined],
  ["mariadbd", "mariadb_upgrade_info", "10.11.23-MariaDB", "10.11", undefined, undefined],
  ["mariadbd", "mysql_upgrade_info", "10.6.19-MariaDB", "10.11", undefined, undefined],
  ["mariadbd", undefined, undefined, "10.11", undefined, undefined],
  ["mariadbd", "mariadb_upgrade_info", "garbage", "10.11", undefined, undefined],
  ["mariadbd", "mariadb_upgrade_info", "11.4.13-MariaDB", "10.11", "11.8", "11.8.6-MariaDB"],
  ["mysqld", "mysql_upgrade_info", "10.3.39-MariaDB", "10.3", undefined, undefined],
  ["mysqld", "mysql_upgrade_info", "10.4.34-MariaDB", "10.3", "10.4", undefined],
] as const)(
  "with only %s on PATH checks datadir record %s (%s) against running %s",
  async (daemonName, record, value, running, newer, legacy) => {
    if (hostSh === null || hostSed === null) throw new Error("host sh and sed are required");
    const plan = await planMariadb({ extraArgs: ["--max-connections=10", "--init-connect=SELECT 1"] });
    if (!Array.isArray(plan.command)) throw new Error("MariaDB downgrade guard requires a command argv");

    const datadir = await mkdtemp(join(tmpdir(), "lando-mariadb-upgrade-"));
    const bin = join(datadir, "bin");
    try {
      if (record !== undefined) await Bun.write(join(datadir, record), `${value}\n`);
      if (legacy !== undefined) await Bun.write(join(datadir, "mysql_upgrade_info"), `${legacy}\n`);
      const daemon = join(bin, daemonName);
      const entrypoint = join(bin, "docker-entrypoint.sh");
      const version =
        daemonName === "mysqld"
          ? `${running}.39-MariaDB-1:${running}.39+maria~ubu2004`
          : `${running}.19-MariaDB-ubu2204`;
      await Bun.write(
        daemon,
        `#!/bin/sh\n[ "$1" = --version ] || exit 99\nprintf '%s\\n' '${daemonName}  Ver ${version} for debian-linux-gnu'\n`,
      );
      await Bun.write(entrypoint, "#!/bin/sh\nprintf '%s\\n' \"$@\"\n");
      await Promise.all([chmod(daemon, 0o755), chmod(entrypoint, 0o755), symlink(hostSed, join(bin, "sed"))]);

      // The private bin directory is the whole PATH, so a host-installed server cannot leak in.
      const [, ...args] = plan.command.map((arg, index) =>
        index === 2 ? arg.replaceAll("/var/lib/mysql", datadir) : arg,
      );
      const result = Bun.spawnSync([hostSh, ...args], {
        env: { PATH: bin },
        stdout: "pipe",
        stderr: "pipe",
      });

      if (newer !== undefined) {
        expect(result.exitCode).toBe(1);
        expect(result.stdout.toString()).toBe("");
        const refusal = result.stderr.toString().trimEnd().split("\n");
        expect(refusal).toHaveLength(1);
        expect(refusal[0]).toStartWith(`lando-data-version-refused data=${newer} image=${running}:`);
      } else {
        expect(result.exitCode).toBe(0);
        expect(result.stderr.toString()).toBe("");
        expect(result.stdout.toString().trimEnd().split("\n")).toEqual([
          "--port=3306",
          "--max-connections=10",
          "--init-connect=SELECT 1",
        ]);
      }
    } finally {
      await rm(datadir, { recursive: true, force: true });
    }
  },
);
