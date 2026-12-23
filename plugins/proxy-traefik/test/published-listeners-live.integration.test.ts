import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EngineHttpRequest } from "@lando/container-runtime/engine-api";
import { makePodmanApiClient } from "@lando/container-runtime/podman/api-client";
import { resolveLiveProviderSocket } from "@lando/engine/testing/live-provider-socket";
import { runProbe } from "@lando/sdk/probe";
import { type RoutePlan, ServiceName } from "@lando/sdk/schema";
import { Duration, Effect, Schema, Stream } from "effect";

import { routerEntrypointLayout } from "../src/entrypoints.ts";
import {
  TRAEFIK_IMAGE,
  buildTraefikServiceConfig,
  traefikStaticFlags,
} from "../src/global-services/traefik.ts";
import { PUBLISHED_HTTPS_PORT_ENV } from "../src/https-upgrade.ts";
import { renderTraefikDefaultTlsConfig, renderTraefikDynamicConfig } from "../src/routing.ts";
import { routeOwner } from "./route-owner-fixture.ts";
import pem from "./router-certificate-fixtures.json";

const socket = resolveLiveProviderSocket();
const e2e = process.env.LANDO_GUIDE_E2E === "1";

const ExecCreate = Schema.fromJsonString(Schema.Struct({ Id: Schema.String }));
const ExecInspect = Schema.fromJsonString(Schema.Struct({ ExitCode: Schema.Number }));
const ClientResult = Schema.Struct({
  status: Schema.optionalKey(Schema.Number),
  location: Schema.optionalKey(Schema.NullOr(Schema.String)),
  body: Schema.optionalKey(Schema.String),
  error: Schema.optionalKey(Schema.String),
});
const ClientPayload = Schema.fromJsonString(Schema.Record(Schema.String, ClientResult));
const EchoPayload = Schema.fromJsonString(Schema.Struct({ xff: Schema.optionalKey(Schema.String) }));

const decodeDockerStream = (raw: string): string => {
  const bytes = new TextEncoder().encode(raw);
  // Plain text when TTY or unframed; otherwise strip 8-byte multiplexed headers.
  if (bytes.length < 8 || (bytes[0] !== 1 && bytes[0] !== 2)) return raw;
  const chunks: Uint8Array[] = [];
  let offset = 0;
  while (offset + 8 <= bytes.length) {
    const view = new DataView(bytes.buffer, bytes.byteOffset + offset + 4, 4);
    const length = view.getUint32(0, false);
    if (offset + 8 + length > bytes.length) return raw;
    chunks.push(bytes.subarray(offset + 8, offset + 8 + length));
    offset += 8 + length;
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
};

const ensureImage = Effect.fnUntraced(function* (api: ReturnType<typeof makePodmanApiClient>, image: string) {
  const request = api.request;
  if (request === undefined) throw new TypeError("Missing container request API");
  const present = yield* request({ method: "GET", path: `/images/${encodeURIComponent(image)}/json` });
  if (present.status === 404) {
    if (api.stream === undefined) throw new TypeError("Missing image pull API");
    yield* Stream.runDrain(
      api.stream({ method: "POST", path: `/images/create?fromImage=${encodeURIComponent(image)}` }),
    );
  } else {
    expect(present.status).toBe(200);
  }
});

const runLayoutScenario = Effect.fnUntraced(function* (
  socketPath: string,
  advertised: { readonly http: number; readonly https: number },
) {
  const root = yield* Effect.acquireRelease(
    Effect.promise(() => mkdtemp(join(tmpdir(), "lando-published-listeners-"))),
    (dir) => Effect.promise(() => rm(dir, { recursive: true, force: true })),
  );
  const dynamicDir = join(root, "dynamic");
  const certsDir = join(dynamicDir, "certs");
  yield* Effect.promise(() => mkdir(certsDir, { recursive: true }));
  yield* Effect.promise(async () => {
    await writeFile(join(certsDir, "default.crt"), pem.current.certificate);
    await writeFile(join(certsDir, "default.key"), pem.current.privateKey);
    await writeFile(
      join(dynamicDir, "tls-default.yml"),
      renderTraefikDefaultTlsConfig({
        certFile: "/etc/traefik/dynamic/certs/default.crt",
        keyFile: "/etc/traefik/dynamic/certs/default.key",
      }),
    );
  });

  const api = makePodmanApiClient(socketPath, {
    providerId: "lando",
    remediation: "Check the explicit live test socket.",
    env: {},
  });
  const request = api.request;
  if (request === undefined) throw new TypeError("Missing container request API");
  yield* api.ping;
  const checked = (input: EngineHttpRequest, status: number) =>
    request(input).pipe(Effect.tap((response) => Effect.sync(() => expect(response.status).toBe(status))));

  const traefikImage = `docker.io/library/${TRAEFIK_IMAGE}`;
  const nodeImage = "docker.io/library/node:22-alpine";
  yield* ensureImage(api, traefikImage);
  yield* ensureImage(api, nodeImage);

  const suffix = crypto.randomUUID().slice(0, 8);
  const networkName = `lando-pub-net-${suffix}`;
  const backendName = `lando-pub-backend-${suffix}`;
  const traefikName = `lando-pub-traefik-${suffix}`;
  const clientName = `lando-pub-client-${suffix}`;

  yield* Effect.acquireRelease(
    checked(
      {
        method: "POST",
        path: "/networks/create",
        body: { Name: networkName, Driver: "bridge" },
      },
      201,
    ),
    () => request({ method: "DELETE", path: `/networks/${networkName}` }).pipe(Effect.asVoid, Effect.orDie),
  );

  // Echo backend returning caller IP and forwarded headers.
  const backendScript = [
    'const http = require("http");',
    "http.createServer((req, res) => {",
    '  res.writeHead(200, { "content-type": "application/json" });',
    "  res.end(JSON.stringify({ xff: req.headers['x-forwarded-for'], host: req.headers.host, url: req.url }));",
    "}).listen(8080, '0.0.0.0');",
  ].join("\n");

  yield* Effect.acquireRelease(
    checked(
      {
        method: "POST",
        path: `/containers/create?name=${backendName}`,
        body: {
          Image: nodeImage,
          Cmd: ["node", "-e", backendScript],
          NetworkingConfig: { EndpointsConfig: { [networkName]: { Aliases: [backendName] } } },
        },
      },
      201,
    ),
    () =>
      request({ method: "DELETE", path: `/containers/${backendName}?force=true&v=true` }).pipe(
        Effect.asVoid,
        Effect.orDie,
      ),
  );
  yield* checked({ method: "POST", path: `/containers/${backendName}/start` }, 204);

  const owner = routeOwner(`pub-${suffix}`);
  const routes: readonly RoutePlan[] = [
    {
      hostname: "both.test.lndo.site",
      scheme: "both",
      priority: 65_540,
      service: ServiceName.make("web"),
      backend: { service: ServiceName.make("web"), protocol: "http", port: 8080, host: backendName },
    },
    {
      hostname: "secure.test.lndo.site",
      scheme: "https",
      priority: 65_540,
      service: ServiceName.make("web"),
      backend: { service: ServiceName.make("web"), protocol: "http", port: 8080, host: backendName },
    },
  ];
  yield* Effect.promise(() =>
    writeFile(join(dynamicDir, `routes-${owner.ownerKey}.yml`), renderTraefikDynamicConfig(routes, owner)),
  );

  const layout = routerEntrypointLayout(advertised);
  const serviceConfig = buildTraefikServiceConfig({
    http: advertised.http,
    https: advertised.https,
    advertised,
  });
  const readiness = serviceConfig.readiness;
  const readinessCommand = readiness ? readiness.command : undefined;
  if (readinessCommand === undefined || typeof readinessCommand === "string") {
    throw new TypeError("Expected an argv readiness probe on Traefik service config");
  }

  yield* Effect.acquireRelease(
    checked(
      {
        method: "POST",
        path: `/containers/create?name=${traefikName}`,
        body: {
          Image: traefikImage,
          Cmd: [...traefikStaticFlags(layout)],
          Env: [`${PUBLISHED_HTTPS_PORT_ENV}=${advertised.https}`],
          HostConfig: { Binds: [`${dynamicDir}:/etc/traefik/dynamic:ro`] },
          NetworkingConfig: {
            EndpointsConfig: {
              [networkName]: {
                Aliases: [traefikName, "both.test.lndo.site", "secure.test.lndo.site"],
              },
            },
          },
        },
      },
      201,
    ),
    () =>
      request({ method: "DELETE", path: `/containers/${traefikName}?force=true&v=true` }).pipe(
        Effect.asVoid,
        Effect.orDie,
      ),
  );
  yield* checked({ method: "POST", path: `/containers/${traefikName}/start` }, 204);

  const ready = yield* runProbe(
    {
      id: "published-listeners:readiness",
      policy: { maxAttempts: 40, delay: Duration.millis(250), timeout: Duration.seconds(15) },
      classify: { success: (code) => (code === 0 ? "green" : "yellow"), failure: () => "red" },
    },
    Effect.gen(function* () {
      const created = yield* checked(
        {
          method: "POST",
          path: `/containers/${traefikName}/exec`,
          body: { AttachStdout: true, AttachStderr: true, Cmd: [...readinessCommand] },
        },
        201,
      );
      const { Id } = yield* Schema.decodeUnknownEffect(ExecCreate)(created.body);
      yield* checked({ method: "POST", path: `/exec/${Id}/start`, body: { Detach: false, Tty: false } }, 200);
      const info = yield* checked({ method: "GET", path: `/exec/${Id}/json` }, 200);
      return (yield* Schema.decodeUnknownEffect(ExecInspect)(info.body)).ExitCode;
    }),
  );
  expect(ready.outcome).toBe("green");

  const logs = yield* checked(
    { method: "GET", path: `/containers/${traefikName}/logs?stdout=true&stderr=true` },
    200,
  );
  expect(logs.body).not.toContain(" ERR ");

  // Run in-network HTTP/HTTPS checks from a sibling container on the same bridge.
  const clientScript = `
    const http = require("http");
    const https = require("https");
    const call = (proto, host, port, path, method = "GET") => new Promise((resolve) => {
      const mod = proto === "https" ? https : http;
      const req = mod.request({ host, port, path, method, rejectUnauthorized: false }, (res) => {
        let body = "";
        res.on("data", c => body += c);
        res.on("end", () => resolve({ status: res.statusCode, location: res.headers.location ?? null, body }));
      });
      req.on("error", err => resolve({ error: err.code || err.message }));
      req.end();
    });
    (async () => {
      // Traefik is healthy before it has loaded the route file or the backend listens.
      for (let attempt = 0; attempt < 60; attempt += 1) {
        if ((await call("http", "both.test.lndo.site", 80, "/p")).status === 200) break;
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
      const out = {
        portlessHttp: await call("http", "both.test.lndo.site", 80, "/p"),
        portlessHttps: await call("https", "both.test.lndo.site", 443, "/p"),
        upgradePortlessGet: await call("http", "secure.test.lndo.site", 80, "/a?x=1", "GET"),
        upgradePortlessPost: await call("http", "secure.test.lndo.site", 80, "/a?x=1", "POST"),
        publishedHttp: await call("http", "both.test.lndo.site", ${layout.published.http.port}, "/p"),
        publishedHttps: await call("https", "both.test.lndo.site", ${layout.published.https.port}, "/p"),
        upgradePublishedGet: await call("http", "secure.test.lndo.site", ${layout.published.http.port}, "/a?x=1", "GET"),
      };
      console.log(JSON.stringify(out));
    })();
  `;

  yield* Effect.acquireRelease(
    checked(
      {
        method: "POST",
        path: `/containers/create?name=${clientName}`,
        body: {
          Image: nodeImage,
          Cmd: ["node", "-e", clientScript],
          NetworkingConfig: { EndpointsConfig: { [networkName]: {} } },
        },
      },
      201,
    ),
    () =>
      request({ method: "DELETE", path: `/containers/${clientName}?force=true&v=true` }).pipe(
        Effect.asVoid,
        Effect.orDie,
      ),
  );
  yield* checked({ method: "POST", path: `/containers/${clientName}/start` }, 204);
  yield* checked({ method: "POST", path: `/containers/${clientName}/wait` }, 200);
  const clientLogs = yield* checked(
    { method: "GET", path: `/containers/${clientName}/logs?stdout=true&stderr=true` },
    200,
  );
  const parsed = yield* Schema.decodeUnknownEffect(ClientPayload)(decodeDockerStream(clientLogs.body).trim());

  expect(parsed.portlessHttp?.status).toBe(200);
  expect(parsed.portlessHttps?.status).toBe(200);
  const expectedLocation =
    advertised.https === 443
      ? "https://secure.test.lndo.site/a?x=1"
      : `https://secure.test.lndo.site:${advertised.https}/a?x=1`;
  expect(parsed.upgradePortlessGet).toMatchObject({ status: 302, location: expectedLocation });
  expect(parsed.upgradePortlessPost).toMatchObject({ status: 307, location: expectedLocation });

  if (layout.published.http.kind === "served") {
    expect(parsed.publishedHttp?.status).toBe(200);
    expect(parsed.publishedHttps?.status).toBe(200);
    const echo = yield* Schema.decodeUnknownEffect(EchoPayload)(parsed.publishedHttp?.body ?? "{}");
    expect(echo.xff).toBeDefined();
    expect(echo.xff).not.toBe("127.0.0.1");
    expect(parsed.upgradePublishedGet).toMatchObject({ status: 302, location: expectedLocation });
  } else {
    expect(parsed.publishedHttp?.error).toBe("ECONNREFUSED");
    expect(parsed.publishedHttps?.error).toBe("ECONNREFUSED");
  }
});

test.skipIf(socket === undefined && !e2e)(
  "serves published ports in-network on 8080/8443, parks loopback listeners on 80/443, and upgrades HTTPS-only routes",
  async () => {
    if (socket === undefined) throw new TypeError("LANDO_GUIDE_E2E=1 requires an answering Podman socket");
    await Effect.runPromise(
      Effect.gen(function* () {
        yield* Effect.scoped(runLayoutScenario(socket.socketPath, { http: 80, https: 443 }));
        yield* Effect.scoped(runLayoutScenario(socket.socketPath, { http: 8080, https: 8443 }));
      }),
    );
  },
  90_000,
);
