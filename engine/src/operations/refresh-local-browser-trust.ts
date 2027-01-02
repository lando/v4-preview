import { LocalCaTrustSource, isLocalProbeHost } from "@lando/http-client/local-ca-trust";
import type { StartedService, TrustStoreState } from "@lando/sdk/schema";
import {
  BROWSER_TRUST_REFRESH_MS,
  BrowserTrustRefreshDeadline,
  type EventServiceShape,
  browserTrustClockMs,
} from "@lando/sdk/services";
import { Cause, Effect, Option } from "effect";
import { resolveRouterDefaultDomain } from "../config/router-default-domain.ts";
import {
  LOCAL_CA_TRUST_REMEDIATION,
  publishTrustStoreChanges,
  trustStoreSentence,
} from "../http/local-ca-trust.ts";
import { CertificateAuthorityResolver } from "../plugins/certificate-authority-resolver.ts";
import { publishCommandWarnings } from "../services/command-warnings.ts";
import { resolveScanRedactor } from "../subsystems/scanner/redactor.ts";
import { activeHostHttpAddresses } from "./service-connections.ts";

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
  const deadline = (yield* browserTrustClockMs) + BROWSER_TRUST_REFRESH_MS;
  const settled = yield* Effect.exit(
    refresh.pipe(
      Effect.provideService(BrowserTrustRefreshDeadline, deadline),
      Effect.timeout(BROWSER_TRUST_REFRESH_MS),
    ),
  );
  const warn = Effect.fnUntraced(function* (
    message: string,
    state: Exclude<TrustStoreState, "trusted">,
    remediation = LOCAL_CA_TRUST_REMEDIATION,
  ) {
    const redactor = yield* resolveScanRedactor;
    yield* publishCommandWarnings(
      [
        {
          code: "LANDO_CA_TRUST_INCOMPLETE",
          message: redactor.redactString(message),
          remediation: redactor.redactString(remediation),
          context: { store: "browser", state, reason: "refresh-incomplete" },
        },
      ],
      { events },
    );
  });
  if (settled._tag === "Failure") {
    if (Cause.hasInterrupts(settled.cause)) return yield* Effect.interrupt;
    const failure = Cause.findErrorOption(settled.cause);
    const reason = Option.isNone(failure)
      ? "the certificate authority failed."
      : failure.value._tag === "TimeoutError"
        ? `the ${BROWSER_TRUST_REFRESH_MS / 1_000}-second time limit expired.`
        : failure.value.message;
    return yield* warn(`Lando could not check whether browsers trust the local CA: ${reason}`, "unknown");
  }
  yield* publishTrustStoreChanges(settled.value, events);
  const failures = settled.value.filter(({ state }) => state !== "trusted");
  if (failures.length === 0) return;
  const remedies = new Set(failures.map(({ remediation }) => remediation ?? LOCAL_CA_TRUST_REMEDIATION));
  yield* warn(
    failures.map(trustStoreSentence).join(" "),
    failures.some(({ state }) => state === "untrusted") ? "untrusted" : "unknown",
    [...remedies].join(" "),
  );
});
