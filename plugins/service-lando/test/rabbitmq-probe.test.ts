import { expect, test } from "bun:test";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { containerHelperDistPath } from "@lando/container-runtime/container-helper/source";
import { compileServiceProbe } from "@lando/container-runtime/service-probe";
import { ServiceName, effectiveReadiness, landoNetworkingPlan } from "@lando/sdk/schema";
import { Effect, Result } from "effect";
import { rabbitmqServiceType } from "../src/services/rabbitmq.ts";
import { rabbitmqProbes } from "../src/services/rabbitmq-probes.ts";
import { composeCatalogConfigPlan } from "./support/catalog-config-app.ts";

const HELPER = "/run/lando/helper/engines/lando-container-helper";

const localProbe = (role: "healthcheck" | "readiness", port: number): string[] => {
  const plan = {
    slug: "rabbit-probe",
    networking: landoNetworkingPlan({
      slug: "rabbit-probe",
      serviceNames: ["queue"],
      sharedCrossAppNetwork: false,
      perAppBridge: true,
    }),
  };
  const service = { name: ServiceName.make("queue"), endpoints: [] };
  const compiled = Result.getOrThrow(compileServiceProbe(rabbitmqProbes(port)[role], plan, service));
  if (compiled === undefined) throw new Error(`Missing compiled ${role} probe`);
  const argv = [...compiled];
  argv[0] = containerHelperDistPath(process.arch === "arm64" ? "arm64" : "x64");
  const host = argv.indexOf("--host");
  if (host === -1) throw new Error("Missing --host");
  argv[host + 1] = "127.0.0.1";
  return argv;
};

test.skipIf(process.platform !== "linux").each([
  { role: "healthcheck", listening: true, clientExit: 37, expected: 0, launched: false },
  { role: "readiness", listening: false, clientExit: 0, expected: 1, launched: false },
  { role: "readiness", listening: true, clientExit: 0, expected: 0, launched: true },
  { role: "readiness", listening: true, clientExit: 37, expected: 37, launched: true },
] as const)("$role gates the Erlang client when listening=$listening (exit=$clientExit)", async (input) => {
  // Given: a real TCP listener and an observable Erlang CLI substitute.
  const root = await mkdtemp(join(tmpdir(), "lando-rabbit-probe-"));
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
  const port = server.port;
  if (!input.listening) server.stop(true);
  try {
    const client = join(root, "rabbitmq-diagnostics");
    await Bun.write(client, '#!/bin/sh\nprintf "%s\\n" "$HOME:$*"\nexit "$CLIENT_EXIT"\n');
    await chmod(client, 0o755);
    const argv = localProbe(input.role, port);
    // When: the compiled probe runs through the real helper with its supplied target and HOME.
    const child = Bun.spawn(argv, {
      env: {
        ...process.env,
        PATH: `${root}:${process.env.PATH}`,
        HOME: root,
        CLIENT_EXIT: String(input.clientExit),
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [exit, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    // Then: health passes, while readiness runs the client after the dial and keeps its failure.
    expect(exit).toBe(input.expected);
    expect(stdout).toBe(input.launched ? `${root}:-q ping\n` : "");
    expect(stderr).toBe(input.listening ? "" : "connection refused\n");
  } finally {
    server.stop(true);
    await rm(root, { recursive: true, force: true });
  }
});

test.each([
  { healthcheck: false, readiness: undefined, healthKind: "none", readyKind: "tcp" },
  { healthcheck: undefined, readiness: false, healthKind: "tcp", readyKind: "none" },
] as const)("keeps probe opt-outs independent: %j", async (input) => {
  // Given: a non-default AMQP listener and one authored opt-out.
  const plan = await Effect.runPromise(
    composeCatalogConfigPlan({
      serviceType: rabbitmqServiceType,
      slug: "rabbit-probes",
      serviceName: "queue",
      appRoot: "/srv/apps/rabbit-probes",
      source: "rabbitmq-probe.test",
      service: {
        type: "rabbitmq",
        port: 5673,
        ...(input.healthcheck === false ? { healthcheck: false } : {}),
        ...(input.readiness === false ? { readiness: false } : {}),
      },
    }),
  );
  const queue = Object.values(plan.services)[0];
  if (queue === undefined) throw new Error("Missing queue");
  // When: startup selects its effective probe.
  const readiness = effectiveReadiness(queue);
  // Then: disabling either role leaves the other role and its target intact.
  expect(queue.healthcheck?.kind).toBe(input.healthKind);
  expect(readiness?.kind).toBe(input.readyKind);
  const active = input.healthcheck === false ? readiness : queue.healthcheck;
  expect(active?.target).toEqual({ port: 5673, transport: "tcp", names: [], primary: false });
  expect(active?.user).toBeUndefined();
});

test("compiles a plain dial for health and a dial-then-ping for readiness", async () => {
  // Given
  const plan = await Effect.runPromise(
    composeCatalogConfigPlan({
      serviceType: rabbitmqServiceType,
      slug: "rabbit-probes",
      serviceName: "queue",
      appRoot: "/srv/apps/rabbit-probes",
      source: "rabbitmq-probe.test",
      service: { type: "rabbitmq" },
    }),
  );
  const queue = plan.services[ServiceName.make("queue")];
  if (queue?.healthcheck === undefined || queue.readiness === undefined)
    throw new Error("Missing RabbitMQ probes");
  // When
  const healthcheck = Result.getOrThrow(compileServiceProbe(queue.healthcheck, plan, queue));
  const readiness = Result.getOrThrow(compileServiceProbe(queue.readiness, plan, queue));
  // Then
  expect(healthcheck).toEqual([HELPER, "probe-tcp", "--host", "queue", "--port", "5672", "--timeout", "5"]);
  expect(readiness).toEqual([
    HELPER,
    "probe-tcp",
    "--host",
    "queue",
    "--port",
    "5672",
    "--timeout",
    "5",
    "--",
    "rabbitmq-diagnostics",
    "-q",
    "ping",
  ]);
});

test("both probe targets follow the planned AMQP port without overriding identity", () => {
  const probes = rabbitmqProbes(5673);
  for (const probe of Object.values(probes)) {
    expect(probe.target).toEqual({ port: 5673, transport: "tcp", names: [], primary: false });
    expect(probe.user).toBeUndefined();
    expect(probe).toMatchObject({
      intervalSeconds: 10,
      timeoutSeconds: 5,
      retries: 5,
      startPeriodSeconds: 30,
    });
  }
});
