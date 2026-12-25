import { resolveRouterDefaultDomain } from "@lando/engine/config/router-default-domain";
import { DEFAULT_ROUTER_DOMAIN } from "@lando/engine/planner/naming";
import { runProbe } from "@lando/sdk/probe";
import { Duration, Effect, Ref, Result } from "effect";
import type { DoctorFinding } from "./doctor-contract";
import { HostDnsResolver } from "./doctor-host-dns";
import { HOST_DNS_SPEC, passCheck } from "./doctor-subsystem-checks";

export const HOST_DNS_LOOPBACK = "127.0.0.1";
const HOST_DNS_IPV6_LOOPBACK = "::1";

const resolvesToRouterLoopback = (addresses: ReadonlyArray<string>): boolean =>
  addresses.length > 0 &&
  addresses.includes(HOST_DNS_LOOPBACK) &&
  addresses.every((address) => address === HOST_DNS_LOOPBACK || address === HOST_DNS_IPV6_LOOPBACK);

export const buildHostDnsCheck = Effect.fnUntraced(function* (
  fix: boolean,
): Effect.fn.Return<DoctorFinding, never, HostDnsResolver> {
  const baseDomain = (yield* resolveRouterDefaultDomain).toLowerCase();
  const loopback = HOST_DNS_LOOPBACK;
  const resolver = yield* HostDnsResolver;
  const hostname = `lando-doctor-probe.${baseDomain}`;
  const addressesRef = yield* Ref.make<ReadonlyArray<string>>([]);
  const resolved = yield* Effect.result(
    runProbe(
      {
        id: "doctor.host-dns",
        policy: { maxAttempts: 1, timeout: Duration.millis(1500) },
        classify: {
          success: (value) => (value === true ? "green" : "red"),
          failure: () => "red",
        },
      },
      resolver.lookup(hostname).pipe(
        Effect.tap((addresses) => Ref.set(addressesRef, addresses)),
        Effect.map(resolvesToRouterLoopback),
      ),
    ),
  );
  const addresses = yield* Ref.get(addressesRef);
  const dnsReady = Result.isSuccess(resolved) && resolved.success.outcome === "green";
  const dnsContext: Record<string, string | ReadonlyArray<string>> = {
    subsystem: "host-dns",
    baseDomain,
    loopback,
    dnsHostname: hostname,
    dnsResolved: String(dnsReady),
    ...(addresses.length === 0 ? {} : { dnsAddresses: addresses }),
  };
  if (dnsReady) return passCheck(HOST_DNS_SPEC, dnsContext);

  const cause =
    baseDomain === DEFAULT_ROUTER_DOMAIN
      ? `${baseDomain} relies on public DNS, which fails offline or behind a resolver that drops loopback answers (DNS-rebinding protection).`
      : `Lando does not configure DNS for ${baseDomain}.`;
  const ipv6OnlyLoopback =
    addresses.length > 0 && addresses.every((address) => address === HOST_DNS_IPV6_LOOPBACK);
  let manualRemediation: string;
  if (ipv6OnlyLoopback) {
    manualRemediation = `Host DNS for ${hostname} resolved only to ${HOST_DNS_IPV6_LOOPBACK} (IPv6 loopback), while Lando's default router binds ${loopback}. Configure your OS resolver or hosts setup so ${baseDomain} and *.${baseDomain} also resolve to ${loopback}, then run \`lando doctor\` again.`;
  } else if (baseDomain === "localhost") {
    manualRemediation = `Host DNS does not resolve ${hostname} to ${loopback}. Make ${hostname} resolve to ${loopback} with a hosts entry or resolver configuration, then run \`lando doctor\` again.`;
  } else {
    manualRemediation = `Host DNS does not resolve ${hostname} to ${loopback}. ${cause} Add a local DNS rule (dnsmasq or your OS resolver) that resolves *.${baseDomain} to ${loopback}, then run \`lando doctor\` again.`;
  }
  return {
    name: HOST_DNS_SPEC.name,
    status: "warn",
    severity: "warn",
    recovery: "manual",
    context: {
      ...dnsContext,
      ...(fix ? { fixOutcome: "skipped-manual" } : {}),
    },
    solutions: [{ kind: "manual", description: manualRemediation }],
  };
});
