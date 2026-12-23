import { describe, expect, test } from "bun:test";
import { DEFAULT_ROUTER_HTTPS_PORTS, DEFAULT_ROUTER_HTTP_PORTS } from "@lando/sdk/schema";

import { ENTRYPOINTS, entryPointsYaml, listenerAddress, routerEntrypointLayout } from "../src/entrypoints.ts";
import { TRAEFIK_HTTPS_PORT, TRAEFIK_HTTP_PORT } from "../src/ports.ts";

describe("routerEntrypointLayout", () => {
  test.each([
    {
      name: "80/443 parks both published listeners behind default management 8080",
      advertised: { http: 80, https: 443 },
      expected: {
        management: 8080,
        published: {
          http: { kind: "parked", port: 8081 },
          https: { kind: "parked", port: 8082 },
        },
      },
      addresses: { http: "127.0.0.1:8081", https: "127.0.0.1:8082" },
    },
    {
      name: "8000/4443 serves both published ports and keeps management 8080",
      advertised: { http: 8000, https: 4443 },
      expected: {
        management: 8080,
        published: {
          http: { kind: "served", port: 8000 },
          https: { kind: "served", port: 4443 },
        },
      },
      addresses: { http: ":8000", https: ":4443" },
    },
    {
      name: "8080/8443 serves both and moves management to 8081",
      advertised: { http: 8080, https: 8443 },
      expected: {
        management: 8081,
        published: {
          http: { kind: "served", port: 8080 },
          https: { kind: "served", port: 8443 },
        },
      },
      addresses: { http: ":8080", https: ":8443" },
    },
    {
      name: "8080/443 serves HTTP on 8080, moves management to 8081, and parks HTTPS on 8082",
      advertised: { http: 8080, https: 443 },
      expected: {
        management: 8081,
        published: {
          http: { kind: "served", port: 8080 },
          https: { kind: "parked", port: 8082 },
        },
      },
      addresses: { http: ":8080", https: "127.0.0.1:8082" },
    },
    {
      name: "advertised ports occupying 8080 and 8081 push management to 8082",
      advertised: { http: 8080, https: 8081 },
      expected: {
        management: 8082,
        published: {
          http: { kind: "served", port: 8080 },
          https: { kind: "served", port: 8081 },
        },
      },
      addresses: { http: ":8080", https: ":8081" },
    },
    {
      name: "unservable collision (both schemes on one port) lets the earlier claim keep it and parks the second",
      advertised: { http: 8080, https: 8080 },
      expected: {
        management: 8081,
        published: {
          http: { kind: "served", port: 8080 },
          https: { kind: "parked", port: 8082 },
        },
      },
      addresses: { http: ":8080", https: "127.0.0.1:8082" },
    },
  ])("$name", ({ advertised, expected, addresses }) => {
    const layout = routerEntrypointLayout(advertised);
    expect(layout).toEqual(expected);
    expect(listenerAddress(layout.published.http)).toBe(addresses.http);
    expect(listenerAddress(layout.published.https)).toBe(addresses.https);
  });

  test("keeps all five listener ports distinct across every default fallback pair and default port pair", () => {
    const httpCandidates = [80, TRAEFIK_HTTP_PORT, ...DEFAULT_ROUTER_HTTP_PORTS];
    const httpsCandidates = [443, TRAEFIK_HTTPS_PORT, ...DEFAULT_ROUTER_HTTPS_PORTS];

    for (const http of httpCandidates) {
      for (const https of httpsCandidates) {
        const layout = routerEntrypointLayout({ http, https });
        const ports = [80, 443, layout.management, layout.published.http.port, layout.published.https.port];
        expect(new Set(ports).size, `collision for ${http}/${https}: ${ports.join(",")}`).toBe(5);
        expect(layout.published.http.kind).toBe(http !== 80 && http !== 443 ? "served" : "parked");
        const httpsServed = https !== 80 && https !== 443 && https !== http;
        expect(layout.published.https.kind).toBe(httpsServed ? "served" : "parked");
      }
    }
  });

  test("formats flow entrypoint lists from the canonical tuple", () => {
    expect(entryPointsYaml("http")).toBe(`[${ENTRYPOINTS.http.join(", ")}]`);
    expect(entryPointsYaml("https")).toBe(`[${ENTRYPOINTS.https.join(", ")}]`);
  });
});
