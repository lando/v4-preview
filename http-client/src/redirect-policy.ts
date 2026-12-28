import { RedirectError } from "@lando/sdk/errors";

import {
  type IpAddressClass,
  type ResolvedNetworkTrust,
  classifyIpLiteral,
  isLexicalLoopbackHost,
} from "./network-trust.ts";

/** The verified network position of the hop that produced a redirect. */
export type HopLocality = "loopback" | "link-local" | "private-direct" | "public";

const localityForClass = (classified: IpAddressClass): HopLocality => {
  switch (classified) {
    case "loopback":
      return "loopback";
    case "link-local":
      return "link-local";
    case "private":
      return "private-direct";
    case "public":
      return "public";
  }
};

export const initialRedirectLocality = (hostname: string): HopLocality => {
  if (isLexicalLoopbackHost(hostname)) return "loopback";
  const classified = classifyIpLiteral(hostname);
  return classified === undefined ? "public" : localityForClass(classified);
};

export interface InitialHopInput {
  readonly hostname: string;
  readonly lookup: (hostname: string) => Promise<ReadonlyArray<string>>;
  readonly pinDirectRedirects: boolean;
}

export interface InitialHopDecision {
  readonly locality: HopLocality;
  readonly pinnedAddresses: ReadonlyArray<string> | undefined;
}

export const resolveInitialHop = async (input: InitialHopInput): Promise<InitialHopDecision> => {
  const publicDecision: InitialHopDecision = { locality: "public", pinnedAddresses: undefined };
  if (isLexicalLoopbackHost(input.hostname) || classifyIpLiteral(input.hostname) !== undefined)
    return { locality: initialRedirectLocality(input.hostname), pinnedAddresses: undefined };
  let addresses: ReadonlyArray<string>;
  try {
    addresses = await input.lookup(input.hostname);
  } catch {
    // DNS failures fall through to the transport so callers see native error codes.
    return publicDecision;
  }
  if (addresses.length === 0) return publicDecision;
  const classes: IpAddressClass[] = [];
  for (const address of addresses) {
    const classified = classifyIpLiteral(address);
    if (classified === undefined) return publicDecision;
    classes.push(classified);
  }
  if (classes.every((classified) => classified === "public")) return publicDecision;
  if (input.pinDirectRedirects) return { locality: "public", pinnedAddresses: addresses };
  const [onlyClass] = classes;
  if (onlyClass === undefined || new Set(classes).size !== 1) return publicDecision;
  return { locality: localityForClass(onlyClass), pinnedAddresses: undefined };
};

const normalizeHost = (host: string): string => {
  const lowered = host.toLowerCase();
  const withoutDot = lowered.endsWith(".") ? lowered.slice(0, -1) : lowered;
  const unbracketed =
    withoutDot.startsWith("[") && withoutDot.endsWith("]") ? withoutDot.slice(1, -1) : withoutDot;
  if (unbracketed.includes(":")) {
    try {
      const parsed = new URL(`http://[${unbracketed}]/`).hostname;
      return parsed.startsWith("[") && parsed.endsWith("]") ? parsed.slice(1, -1) : parsed;
    } catch {
      return unbracketed;
    }
  }
  return unbracketed;
};

const isAllowedPrivateHost = (host: string, trust: ResolvedNetworkTrust | undefined): boolean => {
  const allowed = trust?.redirects?.allowPrivateHosts;
  if (allowed === undefined || allowed.length === 0) return false;
  const target = normalizeHost(host);
  return allowed.some((entry) => normalizeHost(entry) === target);
};

const loopbackError = (redirectingOrigin: string, targetHost: string): RedirectError =>
  new RedirectError({
    message: "remote redirect to loopback forbidden",
    urlOrigin: redirectingOrigin,
    reason: "loopback",
    targetHost,
    remediation: "Request the local endpoint directly rather than following a remote Location to loopback.",
  });

const linkLocalError = (redirectingOrigin: string, targetHost: string): RedirectError =>
  new RedirectError({
    message: "remote redirect to link-local address forbidden",
    urlOrigin: redirectingOrigin,
    reason: "link-local",
    targetHost,
    remediation:
      "Request the link-local endpoint directly rather than following a remote Location to a link-local address; allowPrivateHosts never permits loopback or link-local targets.",
  });

const privateError = (redirectingOrigin: string, targetHost: string): RedirectError =>
  new RedirectError({
    message: "remote redirect to private address forbidden",
    urlOrigin: redirectingOrigin,
    reason: "private",
    targetHost,
    remediation:
      "If the private mirror is trusted, add its exact hostname to outboundRedirects.allowPrivateHosts; otherwise redirect to a public endpoint.",
  });

const nextLocality = (current: HopLocality, target: IpAddressClass): HopLocality => {
  switch (target) {
    case "loopback":
      return "loopback";
    case "link-local":
      return "link-local";
    case "private":
      return current === "public" ? "public" : "private-direct";
    case "public":
      return "public";
  }
};

const lexicalTargetClass = (
  next: URL,
): { readonly loopback: boolean; readonly address: IpAddressClass | undefined } => ({
  loopback: isLexicalLoopbackHost(next.hostname),
  address: classifyIpLiteral(next.hostname),
});

const assertLexicalTargetAllowed = (
  input: RedirectHopInput,
  lexical: { readonly loopback: boolean; readonly address: IpAddressClass | undefined },
): void => {
  if (lexical.loopback && input.currentLocality !== "loopback")
    throw loopbackError(input.redirectingOrigin, input.next.hostname);
  if (lexical.address === "link-local" && input.currentLocality !== "link-local")
    throw linkLocalError(input.redirectingOrigin, input.next.hostname);
  if (
    lexical.address === "private" &&
    input.currentLocality === "public" &&
    !isAllowedPrivateHost(input.next.hostname, input.trust)
  )
    throw privateError(input.redirectingOrigin, input.next.hostname);
};

const resolveTargetClass = async (
  input: RedirectHopInput,
  lookup: (hostname: string) => Promise<ReadonlyArray<string>>,
): Promise<{ readonly target: IpAddressClass; readonly addresses: ReadonlyArray<string> }> => {
  const addresses = await lookup(input.next.hostname);
  if (addresses.length === 0) throw new Error(`DNS lookup returned no addresses for ${input.next.hostname}`);
  const classes: IpAddressClass[] = [];
  for (const address of addresses) {
    const classified = classifyIpLiteral(address);
    if (classified === undefined)
      throw new Error(`DNS lookup returned an invalid address for ${input.next.hostname}`);
    classes.push(classified);
  }
  if (classes.includes("loopback") && input.currentLocality !== "loopback")
    throw loopbackError(input.redirectingOrigin, input.next.hostname);
  if (classes.includes("link-local") && input.currentLocality !== "link-local")
    throw linkLocalError(input.redirectingOrigin, input.next.hostname);
  if (
    classes.includes("private") &&
    input.currentLocality === "public" &&
    !isAllowedPrivateHost(input.next.hostname, input.trust)
  )
    throw privateError(input.redirectingOrigin, input.next.hostname);
  const target: IpAddressClass = classes.includes("loopback")
    ? "loopback"
    : classes.includes("link-local")
      ? "link-local"
      : classes.includes("private")
        ? "private"
        : "public";
  return { target, addresses };
};

export interface RedirectHopInput {
  readonly currentLocality: HopLocality;
  readonly redirectingOrigin: string;
  readonly next: URL;
  readonly trust: ResolvedNetworkTrust | undefined;
  readonly proxied: boolean;
  readonly lookup: ((hostname: string) => Promise<ReadonlyArray<string>>) | undefined;
}

export const localityFromConnectedAddress = (
  previous: HopLocality,
  address: string,
  allowlistedMirror: boolean,
): HopLocality => {
  const classified = classifyIpLiteral(address);
  if (classified === undefined) return "public";
  if (allowlistedMirror && classified === "private") return "public";
  return nextLocality(previous, classified);
};

export interface RedirectHopDecision {
  readonly locality: HopLocality;
  readonly pinnedAddresses: ReadonlyArray<string> | undefined;
  readonly allowlistedMirror: boolean;
}

export const validateRedirectHop = async (input: RedirectHopInput): Promise<RedirectHopDecision> => {
  const lexical = lexicalTargetClass(input.next);
  assertLexicalTargetAllowed(input, lexical);
  const allowlistedMirror =
    input.currentLocality === "public" && isAllowedPrivateHost(input.next.hostname, input.trust);
  if (input.proxied || input.lookup === undefined) {
    const target: IpAddressClass = lexical.loopback ? "loopback" : (lexical.address ?? "public");
    return {
      locality: nextLocality(input.currentLocality, target),
      pinnedAddresses: undefined,
      allowlistedMirror,
    };
  }
  if (lexical.address !== undefined)
    return {
      locality: nextLocality(input.currentLocality, lexical.address),
      pinnedAddresses: undefined,
      allowlistedMirror,
    };
  const resolved = await resolveTargetClass(input, input.lookup);
  return {
    locality: nextLocality(input.currentLocality, resolved.target),
    pinnedAddresses: resolved.addresses,
    allowlistedMirror,
  };
};
