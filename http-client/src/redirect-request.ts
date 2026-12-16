import { RedirectError } from "@lando/sdk/errors";

export const parseRedirectTarget = (location: string, current: URL): URL => {
  let next: URL;
  try {
    next = new URL(location, current);
  } catch {
    throw new RedirectError({
      reason: "malformed",
      message: "malformed redirect target",
      urlOrigin: current.origin,
      remediation: "Fix the origin's Location header so it resolves to a valid http(s) URL.",
    });
  }
  const protocolUnsupported = next.protocol !== "http:" && next.protocol !== "https:";
  if (protocolUnsupported || next.username !== "" || next.password !== "") {
    throw new RedirectError({
      reason: protocolUnsupported ? "policy" : "credentials",
      message: "unsupported redirect target",
      urlOrigin: current.origin,
      ...(next.hostname === "" ? {} : { targetHost: next.hostname }),
      remediation: "Use an http(s) Location without embedded credentials for redirect targets.",
    });
  }
  if (current.protocol === "https:" && next.protocol === "http:") {
    throw new RedirectError({
      reason: "downgrade",
      message: "redirect from https to plain http forbidden",
      urlOrigin: current.origin,
      targetHost: next.hostname,
      remediation:
        "Fix the origin so it redirects to an https:// location, or request the final https:// URL directly.",
    });
  }
  return next;
};

export interface RedirectHopRequest {
  readonly status: number;
  readonly method: string;
  readonly body: RequestInit["body"] | undefined;
  readonly headers: Headers;
  readonly current: URL;
  readonly next: URL;
}

export interface RedirectHopRequestUpdate {
  readonly method: string;
  readonly body: RequestInit["body"] | undefined;
}

/** Apply redirect header stripping and method rewriting before the next hop. */
export const prepareRedirectRequest = (input: RedirectHopRequest): RedirectHopRequestUpdate => {
  input.headers.delete("host");
  input.headers.delete("proxy-authorization");
  if (input.current.origin !== input.next.origin) {
    input.headers.delete("authorization");
    input.headers.delete("cookie");
    input.headers.delete("cookie2");
  }
  if (
    ((input.status === 301 || input.status === 302) && input.method === "POST") ||
    (input.status === 303 && input.method !== "HEAD" && input.method !== "GET")
  ) {
    for (const name of [
      "content-length",
      "content-type",
      "content-encoding",
      "content-language",
      "content-location",
    ]) {
      input.headers.delete(name);
    }
    return { method: "GET", body: undefined };
  }
  return { method: input.method, body: input.body };
};
