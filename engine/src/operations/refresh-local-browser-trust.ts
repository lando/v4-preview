import { LocalCaTrustSource, isLocalProbeHost } from "@lando/http-client/local-ca-trust";
import type { StartedService } from "@lando/sdk/schema";
import type { EventServiceShape } from "@lando/sdk/services";
import { Cause, Duration, Effect, Option } from "effect";
import { resolveRouterDefaultDomain } from "../config/router-default-domain.ts";
import { LOCAL_CA_TRUST_REMEDIATION, publishTrustStoreChanges } from "../http/local-ca-trust.ts";
import { CertificateAuthorityResolver } from "../plugins/certificate-authority-resolver.ts";
import { publishCommandWarnings } from "../services/command-warnings.ts";
import { resolveScanRedactor } from "../subsystems/scanner/redactor.ts";
import { activeHostHttpAddresses } from "./service-connections.ts";

const REFRESH_SECONDS = 8;

/** Run the authority's optional upkeep alongside the scan, never as an activation prerequisite. */
export const refreshLocalBrowserTrust = Effect.fnUntraced(function* (
  services: readonly StartedService[],
  events: Pick<EventServiceShape, "publish">,
) {
  const httpsHosts = services.flatMap(activeHostHttpAddresses).flatMap(({ url }) => {
    const parsed = URL.parse(url);
    return parsed?.protocol === "https:" ? [parsed.hostname] : [];
  });
  if (httpsHosts.length === 0) return;
  const source = yield* Effect.serviceOption(LocalCaTrustSource);
  const resolver = yield* Effect.serviceOption(CertificateAuthorityResolver);
  if (Option.isNone(source) || Option.isNone(resolver)) return;

  const refresh = Effect.gen(function* () {
    const domain = yield* resolveRouterDefaultDomain;
    if (!httpsHosts.some((host) => isLocalProbeHost(host, domain))) return [];
    if (!(yield* source.value.trusted)) return [];
    const authority = yield* resolver.value.resolve;
    return yield* authority.refreshTrust ?? Effect.succeed([]);
  });
  const settled = yield* Effect.exit(refresh.pipe(Effect.timeout(Duration.seconds(REFRESH_SECONDS))));
  const warn = Effect.fnUntraced(function* (details: string, remediation: string) {
    const redactor = yield* resolveScanRedactor;
    yield* publishCommandWarnings(
      [
        {
          code: "LANDO_CA_TRUST_INCOMPLETE",
          message: redactor.redactString(`Local CA trust refresh was incomplete: ${details}`),
          remediation: redactor.redactString(remediation),
          context: { store: "browser", state: "unknown", reason: "refresh-incomplete" },
        },
      ],
      { events },
    );
  });
  if (settled._tag === "Failure") {
    if (Cause.hasInterrupts(settled.cause)) return yield* Effect.interrupt;
    const failure = Cause.findErrorOption(settled.cause);
    if (Option.isNone(failure))
      return yield* warn("the certificate authority failed.", LOCAL_CA_TRUST_REMEDIATION);
    const error = failure.value;
    return yield* warn(
      error._tag === "TimeoutError" ? `the ${REFRESH_SECONDS}-second time limit expired.` : error.message,
      error._tag === "TimeoutError" ? LOCAL_CA_TRUST_REMEDIATION : error.remediation,
    );
  }
  yield* publishTrustStoreChanges(settled.value, events);
  const failures = settled.value.filter(({ state }) => state !== "trusted");
  if (failures.length === 0) return;
  yield* warn(
    failures
      .map(({ name, location, state, detail }) => {
        const where = location === undefined ? "" : ` (${location})`;
        return `${name}${where}: ${detail ?? state}`;
      })
      .join("; "),
    LOCAL_CA_TRUST_REMEDIATION,
  );
});
