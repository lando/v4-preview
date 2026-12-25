import { expect, test } from "bun:test";
import { chmod, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { compileServiceProbe } from "@lando/container-runtime/service-probe";
import { type HealthcheckPlan, ServiceName, landoNetworkingPlan } from "@lando/sdk/schema";
import { Result, Schema } from "effect";
import { mongodbProbes } from "../src/services/mongodb-probes.ts";

const HELPER = "/run/lando/helper/engines/lando-container-helper";

const compiled = (probe: HealthcheckPlan, port: number): readonly string[] => {
  const service = {
    name: ServiceName.make("db"),
    endpoints: [{ kind: "internal" as const, port, protocol: "tcp" as const }],
  };
  const plan = {
    slug: "mongo-probe",
    networking: landoNetworkingPlan({
      slug: "mongo-probe",
      serviceNames: ["db"],
      sharedCrossAppNetwork: false,
      perAppBridge: true,
    }),
  };
  const command = Result.getOrThrow(compileServiceProbe(probe, plan, service));
  if (command === undefined) throw new Error("Expected compiled probe argv");
  return command;
};

test.skipIf(process.platform === "win32").each([
  { clientExit: 0, ok: 1, exit: 0 },
  { clientExit: 0, ok: 0, exit: 1 },
  { clientExit: 33, ok: 1, exit: 33 },
])("distinguishes a real listener from protocol status $exit", async (input) => {
  const root = await mkdtemp(join(tmpdir(), "lando-mongo-probe-"));
  const server = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      data() {},
      open(socket) {
        socket.end();
      },
    },
  });
  try {
    const client = join(root, "mongosh");
    await Bun.write(
      client,
      `#!${process.execPath}
const args = process.argv.slice(2);
if (["MONGO_URI", "MONGO_INITDB_ROOT_USERNAME", "MONGO_INITDB_ROOT_PASSWORD"].some((key) => key in process.env)) process.exit(96);
console.log(JSON.stringify({ args, home: process.env.HOME, mode: require("node:fs").statSync(process.env.HOME).mode & 0o777 }));
if (Number(process.env.CLIENT_EXIT)) process.exit(Number(process.env.CLIENT_EXIT));
new Function("db", "quit", args[args.indexOf("--eval") + 1])(
  { adminCommand: () => ({ ok: Number(process.env.PING_OK) }) }, (code) => process.exit(code));
`,
    );
    await chmod(client, 0o755);
    const probes = mongodbProbes(server.port);
    const command = probes.readiness.command;
    if (command === undefined || typeof command === "string") throw new Error("Missing trailing argv");
    // When: the helper runs the trailing argv only after a successful TCP dial.
    const child = Bun.spawn([...command], {
      env: {
        ...process.env,
        PATH: `${root}:${process.env.PATH}`,
        LANDO_PROBE_HOST: "127.0.0.1",
        LANDO_PROBE_PORT: String(server.port),
        CLIENT_EXIT: String(input.clientExit),
        PING_OK: String(input.ok),
        HOME: "/authored-home",
        MONGO_URI: "mongodb://example.invalid/",
        MONGO_INITDB_ROOT_USERNAME: "probe-canary-user",
        MONGO_INITDB_ROOT_PASSWORD: "probe-canary-password",
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [exitCode, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect({ exitCode, stderr }).toEqual({ exitCode: input.exit, stderr: "" });
    const observed = Schema.decodeUnknownSync(
      Schema.Struct({ args: Schema.Array(Schema.String), home: Schema.String, mode: Schema.Number }),
    )(JSON.parse(stdout));
    expect(observed.args).toContain(
      `mongodb://127.0.0.1:${server.port}/admin?directConnection=true&serverSelectionTimeoutMS=2000&connectTimeoutMS=2000&socketTimeoutMS=2000`,
    );
    expect(observed.args).toContain("--norc");
    expect(observed.home).not.toBe("/authored-home");
    expect(observed.mode).toBe(0o700);
    expect(await readdir(dirname(observed.home))).not.toContain(basename(observed.home));
  } finally {
    server.stop(true);
    await rm(root, { recursive: true, force: true });
  }
});

test("compiles a TCP dial before the mongosh follow-up", () => {
  // Given / When
  const probes = mongodbProbes(27017);
  const command = compiled(probes.readiness, 27017);
  // Then
  expect(probes.healthcheck.kind).toBe("tcp");
  expect(command.slice(0, 2)).toEqual([HELPER, "probe-tcp"]);
  expect(command).toContain("--");
  const separator = command.indexOf("--");
  expect(command.slice(0, separator)).toEqual([
    HELPER,
    "probe-tcp",
    "--host",
    "db",
    "--port",
    "27017",
    "--timeout",
    "5",
  ]);
  expect(command.slice(separator + 1, separator + 3)).toEqual(["bash", "-ec"]);
  expect(command[separator + 3]).toContain('HOME="$probe_home" mongosh');
});

test("ongoing health is a plain TCP dial without a Mongo client", () => {
  // Given / When
  const healthcheck = mongodbProbes(27017).healthcheck;
  // Then
  expect(healthcheck).toEqual({
    kind: "tcp",
    target: { port: 27017, transport: "tcp", names: [], primary: false },
    intervalSeconds: 10,
    timeoutSeconds: 5,
    retries: 5,
    startPeriodSeconds: 30,
  });
  expect(compiled(healthcheck, 27017)).toEqual([
    HELPER,
    "probe-tcp",
    "--host",
    "db",
    "--port",
    "27017",
    "--timeout",
    "5",
  ]);
});
