/**
 * Finds the certificate authority of a network that re-signs HTTPS, such as a corporate proxy.
 * Containers trust only public roots, so a request that verifies on this computer but not against
 * the public roots will fail inside them.
 */
import { X509Certificate } from "node:crypto";
import tls from "node:tls";
import { defaultSystemCaPems } from "@lando/http-client/network-trust";
import { escapeDiagnosticText } from "@lando/sdk/renderer";
import { Clock, Context, DateTime, Effect, Option, Result } from "effect";

import { boundedText } from "../../require-confirmation";
import {
  type ResolvedSetupNetworkTrust,
  headSetupDownloads,
  networkTrustFromResolved,
} from "../setup-network-trust";

export interface InterceptingCa {
  /** Safe to print. */
  readonly name: string;
  /** SHA-256 certificate fingerprint, in lowercase hex without separators. */
  readonly fingerprint: string;
  readonly pem: string;
}

export interface HostCaRootsShape {
  /** The public roots this runtime ships with. */
  readonly bundled: () => ReadonlyArray<string>;
  /** Every root this computer trusts. */
  readonly trusted: () => ReadonlyArray<string>;
}

export const HostCaRoots = Context.Reference<HostCaRootsShape>("@lando/core/HostCaRoots", {
  defaultValue: () => ({
    bundled: () => tls.rootCertificates,
    trusted: defaultSystemCaPems,
  }),
});

const PROBE_TIMEOUT_MS = 5_000;
const SEARCH_TIMEOUT = "15 seconds";
const SEARCH_CONCURRENCY = 8;
const MAX_NAME_BYTES = 100;

const hexFingerprint = (certificate: X509Certificate): string =>
  certificate.fingerprint256.replaceAll(":", "").toLowerCase();

const fingerprintOf = Option.liftThrowable((pem: string) => hexFingerprint(new X509Certificate(pem)));

/** The certificate chose this text, so nothing in it may reorder or restyle the terminal. */
const displayName = (certificate: X509Certificate): string => {
  // The `subject` string escapes punctuation with backslashes; the legacy object does not.
  const { CN, O } = certificate.toLegacyObject().subject;
  const name = [CN, O]
    .flat()
    .map((part) => (part ?? "").replace(/[\p{Cf}\p{Zl}\p{Zp}]/gu, "").trim())
    .find((part) => part !== "");
  return name === undefined
    ? "an unnamed certificate authority"
    : boundedText(escapeDiagnosticText(name), MAX_NAME_BYTES);
};

/** None for an unreadable certificate, one that cannot sign others, or an expired one. */
const readAuthority = (pem: string, now: number): Option.Option<InterceptingCa> =>
  Option.liftThrowable(() => new X509Certificate(pem))().pipe(
    Option.filter(
      (certificate) =>
        certificate.ca &&
        Option.exists(DateTime.make(certificate.validTo), (expires) => expires.epochMilliseconds > now),
    ),
    Option.flatMap(
      Option.liftThrowable((certificate) => ({
        name: displayName(certificate),
        fingerprint: hexFingerprint(certificate),
        pem,
      })),
    ),
  );

/** Certificate authorities this computer trusts beyond the public roots. */
const addedRoots = (roots: HostCaRootsShape, now: number): ReadonlyArray<InterceptingCa> => {
  const bundled = new Set(roots.bundled().flatMap((pem) => Option.toArray(fingerprintOf(pem))));
  const added = new Map(
    roots
      .trusted()
      .flatMap((pem) => Option.toArray(readAuthority(pem, now)))
      .filter(({ fingerprint }) => !bundled.has(fingerprint))
      .map((root) => [root.fingerprint, root] as const),
  );
  return [...added.values()];
};

/**
 * The trusted root that signs this network's HTTPS certificates, or undefined when public or
 * configured roots already verify them or the answer is unclear. It never fails: setup only offers
 * something when this finds it.
 */
export const findInterceptingCa = Effect.fn("SetupCommand.findInterceptingCa")(
  function* (network: ResolvedSetupNetworkTrust) {
    const roots = yield* HostCaRoots;
    const trust = networkTrustFromResolved(network);
    const verifyWith = (caPems: ReadonlyArray<string>) =>
      Effect.result(headSetupDownloads({ ...trust, trustHost: false, caPems }, PROBE_TIMEOUT_MS));

    const publicly = yield* verifyWith([...roots.bundled(), ...trust.caPems]);
    if (Result.isSuccess(publicly) || publicly.failure.kind !== "missing-custom-ca") return undefined;

    // Flipped, so the first match ends the search and cancels the other requests.
    return yield* Effect.forEach(
      addedRoots(roots, yield* Clock.currentTimeMillis),
      (root) =>
        Effect.flatMap(verifyWith([root.pem]), (result) =>
          Result.isSuccess(result) ? Effect.fail(root) : Effect.void,
        ),
      { concurrency: SEARCH_CONCURRENCY, discard: true },
    ).pipe(Effect.flip, Effect.option, Effect.map(Option.getOrUndefined));
  },
  Effect.timeoutOption(SEARCH_TIMEOUT),
  Effect.map(Option.getOrUndefined),
);
