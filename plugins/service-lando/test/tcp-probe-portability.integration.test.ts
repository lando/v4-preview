import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { containerHelperDirectory } from "@lando/container-runtime/container-helper";
import { resolveContainerHelper } from "@lando/container-runtime/container-helper/assets";
import { compileServiceProbe } from "@lando/container-runtime/service-probe";
import { ServiceName, landoNetworkingPlan } from "@lando/sdk/schema";
import { Effect, Result } from "effect";
import { tcpProbe } from "../src/services/_tcp-probe.ts";
import { SUPPORTED_PHP_VERSIONS, phpImageFor } from "../src/services/default-images.ts";
import { TOMCAT_CATALOG } from "../src/services/generated/tomcat-catalog.ts";

const images = [
  { image: "mongo:7", port: 27017, command: [] },
  ...["3", "4"].map((version) => ({ image: `rabbitmq:${version}-management`, port: 5672, command: [] })),
  { image: "memcached:1.6", port: 11211, command: ["memcached", "-p", "11211"] },
  {
    image: "valkey/valkey:8",
    port: 6379,
    command: ["valkey-server", "--appendonly", "yes", "--port", "6379"],
  },
  ...Object.values(TOMCAT_CATALOG).map(({ image }) => ({ image, port: 8080, command: [] })),
  ...["5", "latest"].map((version) => ({ image: `phpmyadmin:${version}`, port: 80, command: [] })),
  ...SUPPORTED_PHP_VERSIONS.flatMap((version) => [
    { image: phpImageFor(version, "apache"), port: 80, command: [] },
    { image: phpImageFor(version, "fpm"), port: 9000, command: [] },
  ]),
  { image: "nginx:1.30-alpine", port: 80, command: [] },
  { image: "httpd:2.4-alpine", port: 80, command: [] },
  {
    image: "caddy:2-alpine",
    port: 80,
    command: ["caddy", "file-server", "--listen", ":80", "--root", "/srv"],
  },
  { image: "traefik/whoami:v1.10", port: 80, command: [], minimal: true },
] as const;

const socket = process.env.LANDO_TEST_PODMAN_SOCKET;
const helperTarget = { os: "linux", arch: process.arch === "arm64" ? "arm64" : "x64" } as const;
let helper: { readonly root: string; readonly directory: string } | undefined;

beforeAll(async () => {
  if (socket === undefined) return;
  const root = await mkdtemp(join(tmpdir(), "lando-tcp-helper-"));
  const artifact = await Effect.runPromise(
    resolveContainerHelper(helperTarget, { standalone: false, env: process.env, cacheRoot: root }),
  );
  helper = { root, directory: containerHelperDirectory(artifact) };
});

afterAll(async () => {
  if (helper !== undefined) await rm(helper.root, { recursive: true, force: true });
});

test.skipIf(socket === undefined).each(images)(
  "TCP probe is portable on $image:$port",
  async ({ image, port, command, ...rest }) => {
    // Given: the catalog image's default daemon on its own non-loopback container IP.
    const binary = Bun.which("podman");
    if (socket === undefined || binary === null)
      throw new Error("Live portability needs the Podman socket and CLI on PATH");
    if (helper === undefined) throw new Error("Missing resolved container helper");
    const name = `tcp-portability-${randomUUID().slice(0, 8)}`;
    const serviceName = name;
    const run = async (args: readonly string[]) => {
      const child = Bun.spawn([binary, "--url", `unix://${socket}`, ...args], {
        stdout: "pipe",
        stderr: "pipe",
      });
      const [exit, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      return { exit, stdout, stderr };
    };
    const launched = await run([
      "run",
      "-d",
      "--network",
      "podman",
      "--name",
      name,
      "--volume",
      `${helper.directory}:/run/lando/helper:ro`,
      image,
      ...command,
    ]);
    try {
      expect(launched.exit, launched.stderr).toBe(0);
      const plan = {
        slug: "tcp-portability",
        networking: landoNetworkingPlan({
          slug: "tcp-portability",
          serviceNames: [serviceName],
          sharedCrossAppNetwork: false,
          perAppBridge: true,
        }),
      };
      const service = { name: ServiceName.make(serviceName), endpoints: [] };
      const probe = tcpProbe(port, 10);
      const compiled = Result.getOrThrow(compileServiceProbe(probe, plan, service));
      if (compiled === undefined) throw new Error("Missing compiled probe argv");
      let observed = { exit: 1, stdout: "", stderr: "daemon has not started" };
      // When: the exact compiled helper argv dials that service name, not loopback, after startup.
      for (let attempt = 0; attempt < 60; attempt++) {
        observed = await run(["exec", name, ...compiled]);
        if (observed.exit === 0) break;
        await Bun.sleep(1000);
      }
      // Then: accepting a connection on the service network alias proves the helper path works.
      expect(observed.exit, `${image}: ${observed.stderr}`).toBe(0);
      let tools: ReadonlyArray<string>;
      if ("minimal" in rest && rest.minimal) {
        tools = [];
        for (const tool of ["sh", "bash", "nc"]) {
          const absent = await run(["exec", name, tool, "-c", "exit 0"]);
          expect(absent.exit, `${image} must not ship ${tool}: ${absent.stderr}`).not.toBe(0);
        }
      } else {
        const found = await run([
          "exec",
          name,
          "sh",
          "-c",
          "for tool in bash nc timeout; do command -v $tool || :; done",
        ]);
        expect(found.exit, found.stderr).toBe(0);
        tools = found.stdout.trim().split("\n").filter(Boolean);
      }
      console.log(
        JSON.stringify({
          image,
          service: serviceName,
          port,
          tools,
          probeExit: observed.exit,
          nonLoopback: true,
        }),
      );
    } finally {
      const removed = await run(["rm", "--force", "--volumes", name]);
      expect(removed.exit, removed.stderr).toBe(0);
    }
  },
  240_000,
);
