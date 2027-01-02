import {
  type LocalCaHopTrust,
  LocalCaTrustSource,
  isLocalProbeHost,
} from "@lando/http-client/local-ca-trust";
import { MessageInfoEvent } from "@lando/sdk/events";
import { escapeDiagnosticText } from "@lando/sdk/renderer";
import type { LandoCommandWarning, TrustStoreChange, TrustStoreStatus } from "@lando/sdk/schema";
import type { EventServiceShape } from "@lando/sdk/services";
import { Cause, DateTime, Duration, Effect, Layer, Option } from "effect";
import { resolveRouterDefaultDomain } from "../config/router-default-domain.ts";
import { CertificateAuthorityResolver } from "../plugins/certificate-authority-resolver.ts";
import { publishCommandWarnings } from "../services/command-warnings.ts";

const ROOT_READ_BUDGET = Duration.seconds(2);

export const LOCAL_CA_TRUST_REMEDIATION = "Run `lando setup` without `--skip-install-ca`.";

export const trustStoreDisplayText = (text: string): string =>
  escapeDiagnosticText(text).replace(/[`\p{Cf}]/gu, "?");

/** Why a store is not confirmed to trust the local CA, as one sentence. */
export const trustStoreSentence = ({
  name,
  location,
  state,
  detail,
}: Pick<TrustStoreStatus, "name" | "location" | "state" | "detail">): string => {
  const where = location === undefined ? "" : ` at ${trustStoreDisplayText(location)}`;
  const verdict = state === "unknown" ? "may not trust" : "does not trust";
  const why = detail === undefined ? "" : `: ${detail}`;
  const sentence = `${trustStoreDisplayText(name)}${where} ${verdict} the local CA${why}`;
  return /[.!?]$/u.test(sentence) ? sentence : `${sentence}.`;
};

/** Narrate each verified change, using the same message for setup and refresh. */
export const publishTrustStoreChanges = Effect.fnUntraced(function* (
  stores: readonly TrustStoreChange[],
  events: Pick<EventServiceShape, "publish">,
) {
  for (const { name, location, detail } of stores.filter(({ changed }) => changed)) {
    const where = location === undefined ? "" : ` (${trustStoreDisplayText(location)})`;
    const body = `Trusted the local CA in ${trustStoreDisplayText(name)}${where}.${detail === undefined ? "" : ` ${detail}`}`;
    yield* events
      .publish(MessageInfoEvent.make({ body, timestamp: yield* DateTime.now }))
      .pipe(Effect.ignore);
  }
});

export const localCaUntrustedWarning = (): LandoCommandWarning => ({
  code: "LANDO_LOCAL_CA_UNTRUSTED",
  message:
    "This machine's system trust store does not include the local CA, so browsers may warn on this app's HTTPS URLs.",
  remediation: LOCAL_CA_TRUST_REMEDIATION,
  context: { certsTrusted: "false" },
});

const readRoot = Effect.gen(function* () {
  const resolver = yield* Effect.serviceOption(CertificateAuthorityResolver);
  if (Option.isNone(resolver)) return undefined;
  const resolved = yield* Effect.exit(
    resolver.value.resolve.pipe(
      Effect.flatMap((authority) => authority.root),
      Effect.timeout(ROOT_READ_BUDGET),
    ),
  );
  if (resolved._tag === "Failure") {
    if (Cause.hasInterrupts(resolved.cause)) return yield* Effect.interrupt;
    return undefined;
  }
  return resolved.value;
});

export const layer = Layer.effect(
  LocalCaTrustSource,
  Effect.gen(function* () {
    const domain = yield* Effect.cached(resolveRouterDefaultDomain);
    const root = yield* Effect.cached(readRoot);
    const prepare = Effect.fnUntraced(function* (hostname: string) {
      const zone = yield* domain;
      const isLocalHost = (host: string) => isLocalProbeHost(host, zone);
      if (!isLocalHost(hostname)) return { pem: undefined, isLocalHost } satisfies LocalCaHopTrust;
      const found = yield* root;
      return { pem: found?.certificate, isLocalHost } satisfies LocalCaHopTrust;
    });
    return LocalCaTrustSource.of({
      prepare,
      trusted: Effect.flatMap(root, (found) => Effect.succeed(found?.trusted === true)),
    });
  }),
);

/** One warning when a local HTTPS URL was checked and the host does not trust the CA. */
export const warnIfLocalCaUntrusted = Effect.fnUntraced(function* (
  urls: readonly { readonly url: string }[],
) {
  const https = urls.filter((entry) => entry.url.startsWith("https:"));
  if (https.length === 0) return;
  const source = yield* Effect.serviceOption(LocalCaTrustSource);
  if (Option.isNone(source)) return;
  let localPem = false;
  for (const entry of https) {
    const hostname = URL.parse(entry.url)?.hostname;
    if (hostname === undefined) continue;
    const prepared = yield* source.value.prepare(hostname);
    if (prepared.isLocalHost(hostname) && prepared.pem !== undefined) {
      localPem = true;
      break;
    }
  }
  if (!localPem || (yield* source.value.trusted)) return;
  yield* publishCommandWarnings([localCaUntrustedWarning()]);
});
