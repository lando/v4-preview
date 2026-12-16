import { expect, test } from "bun:test";
import type { TlsPeerInput } from "@lando/http-client/tls-peer";
import { certificateIsCurrent } from "@lando/sdk/certificates";
import { type RoutePlan, ServiceName } from "@lando/sdk/schema";
import type { CertificateSpec } from "@lando/sdk/services";
import { Clock, Effect, Redacted } from "effect";
import { TestClock } from "effect/testing";
import { makeTraefikRouterService } from "../src/proxy.ts";
import { appCertificateFiles, defaultCertificateFiles, defaultDomainFile } from "../src/proxy-paths.ts";
import type { TraefikProxyDependencies } from "../src/proxy-types.ts";
import { app } from "./proxy-tls-harness.ts";
import { makeAcceptanceFixture } from "./route-acceptance-fixture.ts";

// Real ECDSA certificates generated with OpenSSL, valid 2025 through 2045 and signed by one
// throwaway test root. Each leaf covers every identity its scenario requests.
const pems = {
  root: "-----BEGIN CERTIFICATE-----\nMIIBezCCASCgAwIBAgICEAAwCgYIKoZIzj0EAwIwJDEiMCAGA1UEAwwZTGFuZG8g\nTG9jYWxob3N0IFRlc3QgUm9vdDAeFw0yNTAxMDEwMDAwMDBaFw00NTAxMDEwMDAw\nMDBaMCQxIjAgBgNVBAMMGUxhbmRvIExvY2FsaG9zdCBUZXN0IFJvb3QwWTATBgcq\nhkjOPQIBBggqhkjOPQMBBwNCAATcHrkYa3chxjDLucxz2TnBM9qkJSC3c3g9H1cZ\nwsIfaXzvFu+S2/RgRj6A+Epp/xPSHIFS/HDdwr8XqZHmu12Wo0IwQDAPBgNVHRMB\nAf8EBTADAQH/MA4GA1UdDwEB/wQEAwIBBjAdBgNVHQ4EFgQUenBiCI8bAqKZ6elx\n7REapLZ4Y3MwCgYIKoZIzj0EAwIDSQAwRgIhAKZg8TsB8BrMIwyVuZzYH+FftCip\nwNeNnIfFa6rrCSTgAiEA4FmHBOaV7NrZz9I29sMVTXuv4EYY8Sr0XcUa8JAyxLk=\n-----END CERTIFICATE-----\n",
  localhost: {
    certificate:
      "-----BEGIN CERTIFICATE-----\nMIIB1zCCAX2gAwIBAgICEAAwCgYIKoZIzj0EAwIwJDEiMCAGA1UEAwwZTGFuZG8g\nTG9jYWxob3N0IFRlc3QgUm9vdDAeFw0yNTAxMDEwMDAwMDBaFw00NTAxMDEwMDAw\nMDBaMBQxEjAQBgNVBAMMCWxvY2FsaG9zdDBZMBMGByqGSM49AgEGCCqGSM49AwEH\nA0IABCv3s3Ub52CFAZ1P+3XBJyTqo1YnjzH3ev2xidXg0yWnI4WCO9d8mmvtaR1q\nCNep7jBvCrTuCGevFi4W9faiFXmjga4wgaswDAYDVR0TAQH/BAIwADAOBgNVHQ8B\nAf8EBAMCB4AwEwYDVR0lBAwwCgYIKwYBBQUHAwEwNgYDVR0RBC8wLYIJbG9jYWxo\nb3N0ghF0cmFlZmlrLmxvY2FsaG9zdIINYXBwLmxvY2FsaG9zdDAdBgNVHQ4EFgQU\nk1zxLbIhEmHCwlny9mwQOcVHjaswHwYDVR0jBBgwFoAUenBiCI8bAqKZ6elx7REa\npLZ4Y3MwCgYIKoZIzj0EAwIDSAAwRQIhAMM3+4AKwSrSPSv0Jwj3GUpfw0OGj1Q3\na6IABi4K7CasAiBQLxPxlERB4T+7kft3FBn7SeTioSGSWlJjc7Vu4DOmSw==\n-----END CERTIFICATE-----\n",
    privateKey:
      "-----BEGIN PRIVATE KEY-----\nMIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgvzBLfCAuIPnJFhGg\nJafdOwroPbuenC513/gft9Q+MRuhRANCAAQr97N1G+dghQGdT/t1wSck6qNWJ48x\n93r9sYnV4NMlpyOFgjvXfJpr7WkdagjXqe4wbwq07ghnrxYuFvX2ohV5\n-----END PRIVATE KEY-----\n",
  },
  demo: {
    certificate:
      "-----BEGIN CERTIFICATE-----\nMIIB/jCCAaWgAwIBAgICEAEwCgYIKoZIzj0EAwIwJDEiMCAGA1UEAwwZTGFuZG8g\nTG9jYWxob3N0IFRlc3QgUm9vdDAeFw0yNTAxMDEwMDAwMDBaFw00NTAxMDEwMDAw\nMDBaMBsxGTAXBgNVBAMMECouZGVtby5sbmRvLnNpdGUwWTATBgcqhkjOPQIBBggq\nhkjOPQMBBwNCAAR5EiTadmfNrtDic4MhjZNMW0Ld9Hqj1/LYE0yl1VOWdtaVIcel\nACl9h5IxxbvYpBt23LrOklJ22SB19AShSWy7o4HPMIHMMAwGA1UdEwEB/wQCMAAw\nDgYDVR0PAQH/BAQDAgeAMBMGA1UdJQQMMAoGCCsGAQUFBwMBMFcGA1UdEQRQME6C\nECouZGVtby5sbmRvLnNpdGWCDmRlbW8ubG5kby5zaXRlghZ0cmFlZmlrLmRlbW8u\nbG5kby5zaXRlghJhcHAuZGVtby5sbmRvLnNpdGUwHQYDVR0OBBYEFFd4phRZ3dZ+\naOHuU25SzpcLBzD6MB8GA1UdIwQYMBaAFHpwYgiPGwKimenpce0RGqS2eGNzMAoG\nCCqGSM49BAMCA0cAMEQCIFZZaePC5GyuF4Xce5jgGul2L7k2eAexqS3GczyZdwxD\nAiArZ90UlD2ZJR/mwfOmmu7OWppz1A0RwlpcIT+I55VghQ==\n-----END CERTIFICATE-----\n",
    privateKey:
      "-----BEGIN PRIVATE KEY-----\nMIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgIgeQXbeQN36BX/ZG\nzzTMS7Py2Z1rsEzcQA1YwjU9TsKhRANCAAR5EiTadmfNrtDic4MhjZNMW0Ld9Hqj\n1/LYE0yl1VOWdtaVIcelACl9h5IxxbvYpBt23LrOklJ22SB19AShSWy7\n-----END PRIVATE KEY-----\n",
  },
} as const;

const AT = Date.parse("2026-12-15T00:00:00Z");
const SPEC_NAMES = ["localhost", "demo"] as const;

const route = (hostname: string): RoutePlan => ({
  hostname,
  priority: 2,
  scheme: "https",
  service: ServiceName.make("web"),
  backend: { service: ServiceName.make("web"), protocol: "http", port: 8080 },
});

const makeFixture = (defaultDomain: string) => {
  const fixture = makeAcceptanceFixture("linux");
  fixture.files.set(defaultDomainFile(fixture.dependencies.paths), `${defaultDomain}\n`);
  const calls: CertificateSpec[] = [];
  const probes: string[] = [];
  const observeTlsPeer = (input: TlsPeerInput) =>
    Effect.sync(() => void probes.push(input.hostname)).pipe(
      Effect.andThen(Clock.currentTimeMillis),
      Effect.map(
        (now) =>
          SPEC_NAMES.map((name) => pems[name].certificate).find((certificate) =>
            certificateIsCurrent(certificate, { names: [input.hostname], now, root: pems.root }),
          ) ?? "",
      ),
    );
  const dependencies: TraefikProxyDependencies = {
    ...fixture.dependencies,
    observeTlsPeer,
    certificateAuthority: {
      id: "localhost-fixture-ca",
      setup: () => Effect.die("CA setup is forbidden"),
      root: Effect.succeed({ certificate: pems.root, trusted: true }),
      trustStores: Effect.succeed([]),
      issueCert: (spec) =>
        Effect.sync(() => {
          calls.push(spec);
          const pair = spec.cn.includes("localhost") || spec.cn === "localhost" ? pems.localhost : pems.demo;
          return {
            certificate: pair.certificate,
            privateKey: Redacted.make(pair.privateKey),
            root: { certificate: pems.root, trusted: true },
          };
        }),
    },
  };
  const run = <A, E>(effect: Effect.Effect<A, E>) =>
    Effect.runPromise(TestClock.setTime(AT).pipe(Effect.andThen(effect), Effect.provide(TestClock.layer())));
  return {
    ...fixture,
    dependencies,
    calls,
    probes,
    run,
    makeService: () => makeTraefikRouterService(dependencies),
    service: makeTraefikRouterService(dependencies),
  };
};

test("cold and warm HTTPS apply serve a one-label default domain with an exact localhost route", async () => {
  // Given: a router configured with a one-label default domain and a real CA.
  const fixture = makeFixture("localhost");
  const path = route("app.localhost");

  // When: the route is applied cold, then applied again by a fresh router.
  await fixture.run(fixture.service.applyRoutes([path], app));

  // Then: default TLS omits any wildcard and the proof probes only concrete identities.
  expect(fixture.calls).toEqual([
    { cn: "localhost", sans: ["localhost", "traefik.localhost"] },
    { cn: "app.localhost", sans: ["app.localhost"] },
  ]);
  expect(fixture.probes.toSorted()).toEqual(["app.localhost", "localhost", "traefik.localhost"]);
  const defaults = defaultCertificateFiles(fixture.dependencies.paths, "localhost");
  const appFiles = appCertificateFiles(fixture.dependencies.paths, app);
  expect(fixture.files.get(defaults.cert)).toBe(pems.localhost.certificate);
  expect(fixture.files.get(appFiles.cert)).toBe(pems.localhost.certificate);
  expect(
    Bun.YAML.parse(fixture.files.get("/lando/global/proxy-traefik/dynamic/tls-default.yml") ?? ""),
  ).toEqual({
    tls: {
      stores: {
        default: {
          defaultCertificate: {
            certFile: "/etc/traefik/dynamic/certs/default-localhost.crt",
            keyFile: "/etc/traefik/dynamic/certs/default-localhost.key",
          },
        },
      },
    },
  });

  fixture.calls.length = 0;
  fixture.probes.length = 0;
  fixture.operations.length = 0;
  fixture.runtime.requests.length = 0;
  await fixture.run(fixture.makeService().applyRoutes([path], app));

  // Then: the warm apply reuses the stored pair, writes nothing, and still proves served TLS.
  expect(fixture.calls).toEqual([]);
  expect(fixture.operations).toEqual([]);
  expect(fixture.probes.toSorted()).toEqual(["app.localhost", "localhost", "traefik.localhost"]);
  expect(fixture.runtime.requests).toHaveLength(1);
});

test("cold and warm HTTPS apply keep wildcard default TLS for a multi-label default domain", async () => {
  // Given: a router configured with a two-label default domain and a real CA.
  const fixture = makeFixture("demo.lndo.site");
  const path = route("app.demo.lndo.site");

  // When: the route is applied cold, then applied again by a fresh router.
  await fixture.run(fixture.service.applyRoutes([path], app));

  // Then: the default certificate keeps its wildcard and proof also probes a concrete leaf.
  expect(fixture.calls).toEqual([
    {
      cn: "*.demo.lndo.site",
      sans: ["*.demo.lndo.site", "demo.lndo.site", "traefik.demo.lndo.site"],
    },
    { cn: "app.demo.lndo.site", sans: ["app.demo.lndo.site"] },
  ]);
  expect(fixture.probes.toSorted()).toEqual([
    "app.demo.lndo.site",
    "demo.lndo.site",
    "traefik.demo.lndo.site",
    "x.demo.lndo.site",
  ]);

  fixture.calls.length = 0;
  fixture.probes.length = 0;
  fixture.operations.length = 0;
  fixture.runtime.requests.length = 0;
  await fixture.run(fixture.makeService().applyRoutes([path], app));

  // Then: the warm apply reuses the stored pair, writes nothing, and still proves served TLS.
  expect(fixture.calls).toEqual([]);
  expect(fixture.operations).toEqual([]);
  expect(fixture.probes.toSorted()).toEqual([
    "app.demo.lndo.site",
    "demo.lndo.site",
    "traefik.demo.lndo.site",
    "x.demo.lndo.site",
  ]);
  expect(fixture.runtime.requests).toHaveLength(1);
});
