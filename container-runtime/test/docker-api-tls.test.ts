import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import type { ConnectionOptions, TLSSocket } from "node:tls";
import { inspect } from "node:util";
import { taggedErrorJson } from "@lando/sdk/command-result";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import { Cause, Effect, Exit, Option, Redacted, Stream } from "effect";

import {
  dockerApiBaseUrl,
  makeDockerApiClient,
  makeTcpTransportClient,
  resetDockerApiPrefixCache,
} from "../src/docker/api-client.ts";
import { type DockerTlsMaterial, connectTlsSocket, dockerTlsFailure } from "../src/docker/tls.ts";
import { DOCKER_TLS_FIXTURES, type FakeTlsEngine, startFakeTlsEngine } from "./support/docker-tls-engine.ts";

const ctx = { providerId: "docker", remediation: "Start Docker.", env: {} } as const;

const material: DockerTlsMaterial = {
  directory: "/home/me/.docker",
  ca: DOCKER_TLS_FIXTURES.engineCa,
  cert: DOCKER_TLS_FIXTURES.clientCertificate,
  key: Redacted.make(DOCKER_TLS_FIXTURES.clientKey),
};

// A line from the middle of the PEM body: any rendering that included the key would include it.
const keyLine = DOCKER_TLS_FIXTURES.clientKey.split("\n")[2] ?? "";

const engines: FakeTlsEngine[] = [];
const engine = async (options?: Parameters<typeof startFakeTlsEngine>[0]) => {
  const started = await startFakeTlsEngine(options);
  engines.push(started);
  return started;
};

beforeEach(resetDockerApiPrefixCache);
afterEach(async () => {
  resetDockerApiPrefixCache();
  await Promise.all(engines.splice(0).map((started) => started.close()));
});

const info = (host: string, tls: DockerTlsMaterial = material) => {
  const request = makeDockerApiClient({ host, transport: { kind: "tls-material", material: tls } }, ctx, {
    env: {},
  }).request;
  if (request === undefined) throw new Error("Expected a request client");
  return Effect.runPromiseExit(request({ method: "GET", path: "/info" }));
};

const failureOf = (exit: Exit.Exit<unknown, unknown>) => {
  if (!Exit.isFailure(exit)) throw new Error("expected the request to fail");
  const error = Cause.findErrorOption(exit.cause);
  if (Option.isNone(error)) throw new Error(`expected a typed failure, got ${Cause.pretty(exit.cause)}`);
  return error.value;
};

/** Every outward form a failure takes: text, JSON output, machine error, and a traced cause. */
const renderings = (error: unknown): ReadonlyArray<string> => [
  String(error),
  JSON.stringify(error),
  inspect(error, { depth: 10 }),
  Bun.inspect(error),
  JSON.stringify(taggedErrorJson(error)),
  Cause.pretty(Cause.fail(error)),
];

const reasonOf = (error: unknown): unknown =>
  Reflect.get(Object(Reflect.get(Object(error), "details")), "reason");

describe("Docker API over mutual TLS", () => {
  test("a tcp:// endpoint presents the client certificate and reads the engine's answer", async () => {
    const fake = await engine();
    const exit = await info(fake.host);
    if (!Exit.isSuccess(exit)) throw new Error(Cause.pretty(exit.cause));
    expect(exit.value.status).toBe(200);
    expect(JSON.parse(exit.value.body)).toMatchObject({ ID: "fake-tls-engine" });
    expect(fake.clientNames).toContain("lando-test-client");
  });

  test("streams such as exec and logs use the same TLS connection settings", async () => {
    const fake = await engine();
    const client = makeDockerApiClient(
      { host: fake.host, transport: { kind: "tls-material", material } },
      ctx,
      { env: {} },
    );
    if (client.stream === undefined) throw new Error("Expected a stream client");
    const chunks = await Effect.runPromise(
      client.stream({ method: "GET", path: "/containers/web/logs" }).pipe(Stream.runCollect),
    );
    expect(new TextDecoder().decode(Buffer.concat(Array.from(chunks)))).toContain("fake-tls-engine");
    expect(fake.requests.some((line) => line.includes("/containers/web/logs"))).toBe(true);
    expect(fake.clientNames).toContain("lando-test-client");
  });

  test("an engine whose certificate another CA signed receives no request bytes", async () => {
    const fake = await engine({
      certificate: DOCKER_TLS_FIXTURES.rogueEngineCertificate,
      key: DOCKER_TLS_FIXTURES.rogueEngineKey,
    });
    const error = failureOf(await info(fake.host));
    expect(error).toBeInstanceOf(ProviderUnavailableError);
    expect(error).toMatchObject({ details: { reason: "tls-server-certificate" } });
    expect(String(Reflect.get(Object(error), "message"))).toContain("ca.pem in /home/me/.docker");
    expect(String(Reflect.get(Object(error), "remediation"))).toContain("ca.pem");
    expect(fake.receivedBytes()).toBe(0);
    expect(fake.clientNames).toEqual([]);
  });

  test.each(["TLSv1.2", "TLSv1.3"] as const)(
    "an engine on %s that drops the connection without a certificate alert is a generic handshake failure",
    async (maxVersion) => {
      const fake = await engine({ clientCa: DOCKER_TLS_FIXTURES.otherCa, maxVersion });
      const error = failureOf(await info(fake.host));
      expect(error).toBeInstanceOf(ProviderUnavailableError);
      expect(reasonOf(error)).toBe("tls-handshake");
      expect(String(Reflect.get(Object(error), "remediation"))).toContain("TLS port");
      expect(fake.requests).toEqual([]);
    },
  );

  test("the client key never appears in the material or in a failure", async () => {
    const fake = await engine({
      certificate: DOCKER_TLS_FIXTURES.rogueEngineCertificate,
      key: DOCKER_TLS_FIXTURES.rogueEngineKey,
    });
    const refused = await engine({ clientCa: DOCKER_TLS_FIXTURES.otherCa });
    const failures = [failureOf(await info(fake.host)), failureOf(await info(refused.host))];
    for (const rendered of [...renderings(material), ...failures.flatMap(renderings)]) {
      expect(rendered).not.toContain(keyLine);
      expect(rendered).not.toContain("PRIVATE KEY");
    }
  });
});

// A recognisable private-key body that is not a key.
const MALFORMED_KEY_BODY = "U0VDUkVULUtFWS1CWVRFUy1NVVNULU5PVC1MRUFL";
const MALFORMED_KEY = `-----BEGIN PRIVATE KEY-----\n${MALFORMED_KEY_BODY}\n-----END PRIVATE KEY-----\n`;
const MALFORMED_CERTIFICATE =
  "-----BEGIN CERTIFICATE-----\nbm90IGEgY2VydGlmaWNhdGU=\n-----END CERTIFICATE-----\n";

describe("TLS material the client cannot load", () => {
  test.each([
    { name: "a malformed key", tls: { ...material, key: Redacted.make(MALFORMED_KEY) } },
    { name: "a malformed CA", tls: { ...material, ca: MALFORMED_CERTIFICATE } },
    { name: "a malformed certificate", tls: { ...material, cert: MALFORMED_CERTIFICATE } },
    {
      name: "a key from another pair",
      tls: { ...material, key: Redacted.make(DOCKER_TLS_FIXTURES.engineKey) },
    },
  ])("$name fails as tls-material without opening a connection or echoing a key", async ({ tls }) => {
    const fake = await engine();
    const error = failureOf(await info(fake.host, tls));
    expect(error).toBeInstanceOf(ProviderUnavailableError);
    expect(reasonOf(error)).toBe("tls-material");
    expect(fake.clientNames).toEqual([]);
    for (const rendered of renderings(error)) {
      expect(rendered).not.toContain(MALFORMED_KEY_BODY);
      expect(rendered).not.toContain(keyLine);
      expect(rendered).not.toContain(DOCKER_TLS_FIXTURES.engineKey.split("\n")[2] ?? "");
      expect(rendered).not.toContain("PRIVATE KEY");
    }
  });
});

/** A socket that emits what the test scripts, so each handshake ending is reproducible. */
class ScriptedSocket extends EventEmitter {
  authorizationError: Error | undefined = undefined;
  destroyed = false;
  destroy() {
    this.destroyed = true;
  }
}

const handshake = async (script: (socket: ScriptedSocket) => void) => {
  const socket = new ScriptedSocket();
  const connecting = connectTlsSocket(socket as unknown as TLSSocket);
  script(socket);
  const cause = await connecting.then(
    () => undefined,
    (failure: unknown) => failure,
  );
  const listeners = ["connect", "secureConnect", "error", "close"].reduce(
    (count, event) => count + socket.listenerCount(event),
    0,
  );
  const failure = dockerTlsFailure(ctx, material, { method: "GET", path: "/info" }, cause);
  return { cause, listeners, destroyed: socket.destroyed, reason: reasonOf(failure) };
};

const alert = (code: string) => Object.assign(new Error("alert"), { code });

describe("how a handshake ends", () => {
  test.each([
    "ERR_SSL_TLSV1_ALERT_CERTIFICATE_REQUIRED",
    "ERR_SSL_TLSV13_ALERT_CERTIFICATE_REQUIRED",
    "ERR_SSL_SSLV3_ALERT_BAD_CERTIFICATE",
    "ERR_SSL_TLSV1_ALERT_UNKNOWN_CA",
  ])("the engine's %s alert means it refused the client certificate", async (code) => {
    const ended = await handshake((socket) => {
      socket.emit("connect");
      socket.emit("error", alert(code));
    });
    expect(ended).toMatchObject({ reason: "tls-client-certificate", listeners: 0, destroyed: true });
  });

  test.each(["ERR_SSL_SSLV3_ALERT_HANDSHAKE_FAILURE", "ECONNRESET", "ERR_SSL_WRONG_VERSION_NUMBER"])(
    "%s is a generic handshake failure",
    async (code) => {
      const ended = await handshake((socket) => {
        socket.emit("connect");
        socket.emit("error", alert(code));
      });
      expect(ended).toMatchObject({ reason: "tls-handshake", listeners: 0, destroyed: true });
    },
  );

  test("this side rejecting the engine's certificate is a server-certificate failure", async () => {
    const ended = await handshake((socket) => {
      socket.emit("connect");
      socket.authorizationError = new Error("UNABLE_TO_VERIFY_LEAF_SIGNATURE");
      socket.emit("error", alert("UNABLE_TO_VERIFY_LEAF_SIGNATURE"));
    });
    expect(ended).toMatchObject({ reason: "tls-server-certificate", listeners: 0 });
  });

  test("a close before the handshake completes settles as a failure and removes every listener", async () => {
    const ended = await handshake((socket) => {
      socket.emit("connect");
      socket.emit("close");
    });
    expect(ended).toMatchObject({ reason: "tls-handshake", listeners: 0, destroyed: true });
  });

  test("a close before the TCP connection opens is not a TLS failure", async () => {
    const ended = await handshake((socket) => socket.emit("close"));
    expect(ended).toMatchObject({ reason: undefined, listeners: 0 });
    expect(ended.cause).toBeInstanceOf(Error);
  });
});

describe("Docker TCP endpoint ports", () => {
  test.each([
    ["tcp://docker.example", "tls", "docker.example", 2376],
    ["tcp://docker.example", "plain", "docker.example", 2375],
    ["tcp://docker.example:1234", "tls", "docker.example", 1234],
    ["tcp://docker.example:1234", "plain", "docker.example", 1234],
    ["tcp://[::1]", "tls", "::1", 2376],
    ["tcp://[::1]:9999", "tls", "::1", 9999],
    ["tcp://docker.example/v1.43", "tls", "docker.example", 2376],
    ["https://docker.example", "tls", "docker.example", 443],
    ["http://docker.example", "plain", "docker.example", 80],
    ["tcp://127.0.0.1:80", "tls", "127.0.0.1", 80],
    ["tcp://127.0.0.1:80", "plain", "127.0.0.1", 80],
    ["tcp://[::1]:80", "tls", "::1", 80],
    ["tcp://docker.example:443", "tls", "docker.example", 443],
    ["https://docker.example:443", "tls", "docker.example", 443],
    ["http://docker.example:80", "plain", "docker.example", 80],
    ["http://docker.example:80", "tls", "docker.example", 80],
  ] as const)("%s over %s connects to %s port %d", async (dockerHost, mode, host, port) => {
    // Given a Docker host as DOCKER_HOST or a context endpoint spells it.
    const transport =
      mode === "tls" ? ({ kind: "tls-material", material } as const) : ({ kind: "plain" } as const);
    const targets: ConnectionOptions[] = [];
    const client = makeTcpTransportClient(
      dockerApiBaseUrl(dockerHost, transport),
      transport,
      async (target) => {
        targets.push(target);
        return {
          async *[Symbol.asyncIterator]() {
            yield new TextEncoder().encode("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n{}");
          },
          write: () => {},
          end: () => {},
          destroy: () => {},
        };
      },
    );

    // When a request opens the connection.
    await client.request({ method: "GET", path: "/info" });

    // Then it targets the Docker CLI's port for that host.
    expect(targets).toEqual([expect.objectContaining({ host, port })]);
  });
});
