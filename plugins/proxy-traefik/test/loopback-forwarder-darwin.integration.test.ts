import { expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { forwarderAgents, makeForwarderHost } from "../src/loopback-forwarder-host.ts";
import { probeHttp } from "../src/loopback-probe.ts";
import {
  echoEof,
  exchange,
  httpBody,
  httpRequest,
  loopback,
  startEchoBackend,
  startHttpBackend,
  withOpenEcho,
} from "./_support/loopback-forwarder-sockets.ts";
import { forwarderFixture } from "./loopback-forwarder-fixture.ts";
import pem from "./router-certificate-fixtures.json";

const nativeTest = process.platform === "darwin" ? test.serial : test.skip;
const startTls = (port: number, ready = true) =>
  Bun.serve({
    hostname: loopback,
    port,
    tls: { key: pem.current.privateKey, cert: pem.current.certificate },
    fetch: () => new Response("TLS backend", { headers: ready ? { "X-Lando-Router": "no-route" } : {} }),
  });

const fixture = async () => {
  const uid = process.getuid?.() ?? 0;
  expect(uid).toBeGreaterThan(0);
  const directory = await realpath(await mkdtemp(join(tmpdir(), "lando-forwarder-product-")));
  const root = join(directory, "data");
  await mkdir(root);
  const host = makeForwarderHost({
    uid,
    directory: join(directory, "LaunchAgents"),
    label: `dev.lando.test.${crypto.randomUUID()}`,
  });
  return {
    host,
    root,
    directory,
    [Symbol.asyncDispose]: () => rm(directory, { recursive: true, force: true }),
  };
};

const httpThroughAgent = async () => {
  const result = await exchange({ host: loopback, port: 80 }, { bytes: httpRequest });
  expect(result.kind).toBe("eof");
  const [headers, body] = result.body.split("\r\n\r\n");
  expect(headers).toMatch(/^HTTP\/1\.[01] 200\b/);
  expect(body).toBe(httpBody);
};

nativeTest(
  "product LaunchAgents forward both loopback schemes and uninstall releases their listeners",
  async () => {
    await using temp = await fixture();
    const ports = { http: 38080, https: 38443 } as const;
    await using http = await startHttpBackend(ports.http);
    const tls = startTls(ports.https);
    const client = forwarderFixture(temp.host, temp.root);
    try {
      const { applier } = await Effect.runPromise(client.approve);
      await Effect.runPromise(
        Effect.scoped(client.router.setup(client.config, { intent: "configure", hostChanges: applier })),
      );
      expect((await Effect.runPromise(client.router.portSelection ?? Effect.succeed(undefined)))?.mode).toBe(
        "helper",
      );
      await httpThroughAgent();
      expect(
        await probeHttp({
          port: 443,
          role: "https",
          timeoutMs: 2000,
          expectHeader: ["x-lando-router", "no-route"],
        }),
      ).toBe(true);
      for (const agent of forwarderAgents(temp.host)) {
        expect((await Effect.runPromise(temp.host.run(["print", agent.target]))).exitCode).toBe(0);
      }
      const lan = Object.values(networkInterfaces())
        .flatMap((entries) => entries ?? [])
        .find(({ family, internal }) => family === "IPv4" && !internal)?.address;
      if (lan === undefined) throw new Error("Darwin runner must have a LAN IPv4 address");
      for (const port of [80, 443]) {
        expect((await exchange({ host: lan, localAddress: lan, port })).kind).toBe("refused");
      }
      await tls.stop(true);
      await using echo = await startEchoBackend(ports.https);
      const bytes = "half-close echo\n";
      expect(await exchange({ host: loopback, port: 443 }, { bytes, halfClose: true })).toEqual({
        kind: "eof",
        body: bytes + echoEof,
      });
      await withOpenEcho(443, async (ping) => {
        expect(await ping("a")).toBe("a");
        await Promise.all(Array.from({ length: 20 }, httpThroughAgent));
        expect(await ping("b")).toBe("b");
      });
      const deadline = performance.now() + 5_000;
      for (const hop of [http.port, echo.port]) {
        while (true) {
          const status = Bun.spawnSync([
            "/usr/bin/pgrep",
            "-f",
            `nc 127[.]0[.]0[.]1 ${hop}([[:space:]]|$)`,
          ]).exitCode;
          if (status === 1) break;
          expect(status).toBe(0);
          if (performance.now() >= deadline) throw new Error(`The nc child for port ${hop} did not exit`);
          await Bun.sleep(40);
        }
      }
      await Effect.runPromise(client.router.stop);
      await expect(exchange({ host: loopback, port: 80 })).resolves.toMatchObject({ kind: "refused" });
      await echo[Symbol.asyncDispose]();
      const restartedTls = startTls(ports.https);
      try {
        await Effect.runPromise(Effect.scoped(client.router.setup(client.config)));
        await httpThroughAgent();
        expect(
          await probeHttp({
            port: 443,
            role: "https",
            timeoutMs: 2000,
            expectHeader: ["x-lando-router", "no-route"],
          }),
        ).toBe(true);
      } finally {
        await restartedTls.stop(true);
      }
    } finally {
      await tls.stop(true);
      expect(await Effect.runPromise(client.uninstall)).toEqual({ outcome: "completed" });
    }
    for (const [agent, port] of forwarderAgents(temp.host).map(
      (agent) => [agent, agent.scheme === "http" ? 80 : 443] as const,
    )) {
      expect((await Effect.runPromise(temp.host.run(["print", agent.target]))).exitCode).not.toBe(0);
      expect(await Bun.file(agent.path).exists()).toBe(false);
      expect((await exchange({ host: loopback, port })).kind).toBe("refused");
    }
  },
  45_000,
);

nativeTest(
  "a bad HTTPS forward restores usable fallback ports without unloading a foreign job",
  async () => {
    await using temp = await fixture();
    const foreign = `${temp.host.label}.foreign`;
    const foreignPath = join(temp.directory, `${foreign}.plist`);
    await Bun.write(
      foreignPath,
      `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict><key>Label</key><string>${foreign}</string>
<key>ProgramArguments</key><array><string>/usr/bin/true</string></array></dict></plist>`,
    );
    const foreignTarget = `${temp.host.domain}/${foreign}`;
    expect(
      (await Effect.runPromise(temp.host.run(["bootstrap", temp.host.domain, foreignPath]))).exitCode,
    ).toBe(0);
    await using _http = await startHttpBackend(38080);
    const badTls = startTls(38443, false);
    const fallbackTls = startTls(8443);
    await using fallbackHttp = await startHttpBackend(8080);
    const client = forwarderFixture(temp.host, temp.root);
    try {
      const { applier } = await Effect.runPromise(client.approve);
      await Effect.runPromise(
        Effect.scoped(client.router.setup(client.config, { intent: "configure", hostChanges: applier })),
      );
      expect(await Effect.runPromise(client.router.portSelection ?? Effect.succeed(undefined))).toMatchObject(
        {
          mode: "fallback",
          http: { port: fallbackHttp.port },
          https: { port: fallbackTls.port },
        },
      );
      for (const [role, port] of [
        ["http", 8080],
        ["https", 8443],
      ] as const) {
        expect(
          await probeHttp({ port, role, timeoutMs: 2000, expectHeader: ["x-lando-router", "no-route"] }),
        ).toBe(true);
      }
      for (const agent of forwarderAgents(temp.host)) {
        expect((await Effect.runPromise(temp.host.run(["print", agent.target]))).exitCode).not.toBe(0);
        expect(await Bun.file(agent.path).exists()).toBe(false);
      }
      expect((await Effect.runPromise(temp.host.run(["print", foreignTarget]))).exitCode).toBe(0);
      expect(await Bun.file(foreignPath).exists()).toBe(true);
    } finally {
      await badTls.stop(true);
      await fallbackTls.stop(true);
      await Effect.runPromise(client.uninstall);
      await Effect.runPromise(temp.host.run(["bootout", foreignTarget]));
    }
  },
  45_000,
);
