import type { PortNumber } from "@lando/sdk/schema";
import { Effect, Schema } from "effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { HTTPS_UPGRADE_PORT_ACTION } from "../src/https-upgrade.ts";
import { TRAEFIK_HTTPS_PORT } from "../src/ports.ts";
import type { RouteSnapshot } from "../src/route-evidence-match.ts";

const Config = Schema.Struct({
  http: Schema.Struct({
    routers: Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.Unknown)),
    services: Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.Unknown)),
    middlewares: Schema.optionalKey(
      Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.Unknown)),
    ),
  }),
});
const EntryPoints = Schema.Struct({ entryPoints: Schema.Array(Schema.String) });
const AcquisitionHttpsPort = Schema.fromJsonString(Schema.Struct({ httpsPort: Schema.Number }));

const publishedHttpsPort = (files: ReadonlyMap<string, string>): number => {
  for (const [path, content] of files) {
    if (!path.endsWith("/.lando-port-acquisition.json") && !path.endsWith("\\.lando-port-acquisition.json"))
      continue;
    const decoded = Schema.decodeUnknownOption(AcquisitionHttpsPort)(content);
    if (decoded._tag === "Some") return decoded.value.httpsPort;
  }
  return TRAEFIK_HTTPS_PORT;
};

export const persistedRuntimeGraph = (files: ReadonlyMap<string, string>): RouteSnapshot => {
  const routers: Record<string, Readonly<Record<string, unknown>>> = {};
  const services: Record<string, Readonly<Record<string, unknown>>> = {};
  const middlewares: Record<string, unknown> = {};
  const httpsPort = String(publishedHttpsPort(files));
  for (const [path, content] of files) {
    if (!/routes-[^/\\]+\.yml$/.test(path)) continue;
    const evaluated = content.replaceAll(HTTPS_UPGRADE_PORT_ACTION, httpsPort);
    const { http } = Schema.decodeUnknownSync(Config)(Bun.YAML.parse(evaluated));
    for (const [name, router] of Object.entries(http.routers)) {
      const { entryPoints } = Schema.decodeUnknownSync(EntryPoints)(router);
      routers[`${name}@file`] = { ...router, status: "enabled", using: entryPoints };
    }
    for (const [name, service] of Object.entries(http.services))
      services[`${name}@file`] = { ...service, status: "enabled" };
    for (const [name, middleware] of Object.entries(http.middlewares ?? {}))
      middlewares[`${name}@file`] = { ...middleware, status: "enabled" };
  }
  return { routers, services, middlewares };
};

export const makeApplyRuntime = (files: ReadonlyMap<string, string>) => {
  let graph: RouteSnapshot | undefined;
  const requests: string[] = [];
  const httpClient = HttpClient.make((request) =>
    Effect.sync(() => {
      requests.push(request.url);
      return HttpClientResponse.fromWeb(request, Response.json(graph ?? persistedRuntimeGraph(files)));
    }),
  );
  return {
    httpClient,
    requests,
    ownedPublishPorts: (_service: unknown, ports: ReadonlyArray<PortNumber>) => Effect.succeed(ports),
    setGraph: (next: RouteSnapshot) => {
      graph = next;
    },
    followPersisted: () => {
      graph = undefined;
    },
  };
};
