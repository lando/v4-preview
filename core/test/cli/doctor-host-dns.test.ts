import { expect, test } from "bun:test";
import { ConfigError } from "@lando/sdk/errors";
import { GlobalConfig } from "@lando/sdk/schema";
import { ConfigService } from "@lando/sdk/services";
import { Effect, Layer, Schema } from "effect";
import { HostDnsResolver } from "../../src/cli/commands/doctor-host-dns.ts";
import { subsystemDoctor } from "../../src/cli/commands/doctor-subsystems.ts";
import { DefaultSubsystemDoctorLayer, doctorPathsLayer } from "./doctor-subsystem-fixture.ts";

test.each([
  { addresses: ["127.0.0.1"], status: "pass" },
  { addresses: ["127.0.0.1", "::1"], status: "pass" },
  { addresses: ["192.0.2.1"], status: "warn" },
  { addresses: [], status: "warn" },
  { addresses: ["127.0.0.1", "192.0.2.1"], status: "warn" },
  { addresses: ["127.0.0.1", "203.0.113.5"], status: "warn" },
])("inspects host DNS with only a resolver: $addresses", async ({ addresses, status }) => {
  // Given only a host DNS resolver.
  const resolver = HostDnsResolver.of({ lookup: () => Effect.succeed(addresses) });
  // When doctor inspects the host.
  const result = await Effect.runPromise(
    subsystemDoctor().pipe(
      Effect.provideService(HostDnsResolver, resolver),
      Effect.provide(doctorPathsLayer),
    ),
  );
  // Then the verdict reflects DNS alone, without fabricated service status.
  const check = result.checks.find((entry) => entry.name === "host-dns");
  expect(check).toMatchObject({
    status,
    context: {
      baseDomain: "lndo.site",
      dnsHostname: "lando-doctor-probe.lndo.site",
      dnsResolved: String(status === "pass"),
      ...(addresses.length === 0 ? {} : { dnsAddresses: addresses }),
      loopback: "127.0.0.1",
    },
  });
  for (const key of [
    "active",
    "mode",
    "mechanism",
    "subsystemId",
    ...(addresses.length === 0 ? ["dnsAddresses"] : []),
  ]) {
    expect(check?.context).not.toHaveProperty(key);
  }
  expect((result.skipped ?? []).some((entry) => entry.check === "host-dns")).toBe(false);
  if (status === "warn") {
    expect(check?.solutions[0]?.description).toContain("DNS-rebinding protection");
    expect(check?.solutions[0]?.description).toContain("Add a local DNS rule");
  }
});

test("warns with IPv6-only loopback remediation when only ::1 answers", async () => {
  // Given a resolver that returns only the IPv6 loopback address.
  const resolver = HostDnsResolver.of({ lookup: () => Effect.succeed(["::1"]) });
  // When doctor inspects the host.
  const result = await Effect.runPromise(
    subsystemDoctor().pipe(
      Effect.provideService(HostDnsResolver, resolver),
      Effect.provide(doctorPathsLayer),
    ),
  );
  // Then the check warns and names the router bind mismatch with actionable advice.
  const check = result.checks.find((entry) => entry.name === "host-dns");
  expect(check).toMatchObject({
    status: "warn",
    context: {
      baseDomain: "lndo.site",
      dnsHostname: "lando-doctor-probe.lndo.site",
      dnsResolved: "false",
      dnsAddresses: ["::1"],
      loopback: "127.0.0.1",
    },
  });
  const description = check?.solutions[0]?.description ?? "";
  expect(description).toContain("resolved only to ::1 (IPv6 loopback)");
  expect(description).toContain("Lando's default router binds 127.0.0.1");
  expect(description).toContain("OS resolver or hosts setup");
  expect(description).toContain("also resolve to 127.0.0.1");
  expect(description).not.toContain("router.bindAddress");
  expect(description).not.toContain("bind the router");
  expect(description).not.toContain("dnsmasq");
});

test("warns for localhost with loopback remediation and no dnsmasq wildcard advice", async () => {
  // Given a localhost default domain and a resolver that returns only the IPv6 loopback address.
  const config = Schema.decodeUnknownSync(GlobalConfig)({ router: { defaultDomain: "localhost" } });
  const resolver = HostDnsResolver.of({ lookup: () => Effect.succeed(["::1"]) });
  // When doctor inspects the host.
  const result = await Effect.runPromise(
    subsystemDoctor().pipe(
      Effect.provideService(
        ConfigService,
        ConfigService.of({
          load: Effect.succeed(config),
          get: (key) => Effect.succeed(config[key]),
        }),
      ),
      Effect.provideService(HostDnsResolver, resolver),
      Effect.provide(DefaultSubsystemDoctorLayer),
    ),
  );
  // Then the remediation explains the IPv6 loopback answer without dnsmasq advice for localhost.
  const check = result.checks.find((entry) => entry.name === "host-dns");
  expect(check).toMatchObject({
    status: "warn",
    context: {
      baseDomain: "localhost",
      dnsHostname: "lando-doctor-probe.localhost",
      dnsResolved: "false",
      dnsAddresses: ["::1"],
    },
  });
  const description = check?.solutions[0]?.description ?? "";
  expect(description).toContain("::1 (IPv6 loopback)");
  expect(description).toContain("also resolve to 127.0.0.1");
  expect(description).not.toContain("router.bindAddress");
  expect(description).not.toContain("dnsmasq");
  expect(description).not.toContain("Lando does not configure DNS for localhost");
});

test("skips host DNS when no resolver is provided", async () => {
  // Given no host services or resolver.
  // When doctor inspects the available context.
  const result = await Effect.runPromise(subsystemDoctor().pipe(Effect.provide(doctorPathsLayer)));
  // Then it explains the missing inspection capability.
  expect(result.checks.some((entry) => entry.name === "host-dns")).toBe(false);
  expect(result.skipped).toContainEqual({
    check: "host-dns",
    reason: "Host DNS resolver was not provided; no host DNS inspection was performed.",
  });
});

test.each(["lndo.test", "LNDO.Test"])(
  "warns for an unresolved configured domain %s even when the default domain resolves",
  async (defaultDomain) => {
    // Given
    const config = Schema.decodeUnknownSync(GlobalConfig)({ router: { defaultDomain } });
    const hostnames: string[] = [];
    const resolver = HostDnsResolver.of({
      lookup: (hostname) =>
        Effect.sync(() => {
          hostnames.push(hostname);
          return hostname === "lando-doctor-probe.lndo.site" ? ["127.0.0.1"] : [];
        }),
    });

    // When
    const result = await Effect.runPromise(
      subsystemDoctor().pipe(
        Effect.provideService(
          ConfigService,
          ConfigService.of({
            load: Effect.succeed(config),
            get: (key) => Effect.succeed(config[key]),
          }),
        ),
        Effect.provideService(HostDnsResolver, resolver),
        Effect.provide(DefaultSubsystemDoctorLayer),
      ),
    );

    // Then
    expect(hostnames).toEqual(["lando-doctor-probe.lndo.test"]);
    const check = result.checks.find((entry) => entry.name === "host-dns");
    expect(check).toMatchObject({
      status: "warn",
      recovery: "manual",
      context: { baseDomain: "lndo.test", dnsHostname: "lando-doctor-probe.lndo.test", dnsResolved: "false" },
    });
    expect(check?.solutions[0]?.command).toBeUndefined();
  },
);

test("does not run host DNS checks when config construction fails", async () => {
  // Given
  const failure = new ConfigError({
    message: "config unavailable",
    path: "/config.yml",
    remediation: "Restore /config.yml for the doctor fixture.",
  });
  const config = Layer.effect(ConfigService, Effect.fail(failure));

  // When
  const result = await Effect.runPromise(
    subsystemDoctor()
      .pipe(
        Effect.provide(config),
        Effect.provideService(
          HostDnsResolver,
          HostDnsResolver.of({ lookup: () => Effect.succeed(["127.0.0.1"]) }),
        ),
        Effect.provide(DefaultSubsystemDoctorLayer),
      )
      .pipe(Effect.result),
  );

  // Then
  expect(result).toMatchObject({ _tag: "Failure", failure });
});
