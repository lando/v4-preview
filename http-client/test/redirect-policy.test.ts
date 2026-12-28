import { expect, test } from "bun:test";
import { Cause, Effect, Exit } from "effect";
import * as HttpClient from "effect/http/HttpClient";
import type { DirectHttpTransport } from "../src/direct-http.ts";
import { RequestPolicy, type RequestPolicyShape, layerWith } from "../src/live.ts";
import { NetworkTrust, type ResolvedNetworkTrust } from "../src/network-trust.ts";

const trustWith = (
  input: {
    readonly proxy?: ResolvedNetworkTrust["proxy"];
    readonly redirects?: NonNullable<ResolvedNetworkTrust["redirects"]>;
  } = {},
): ResolvedNetworkTrust => ({
  proxy: input.proxy ?? { noProxy: [] },
  caPems: [],
  trustHost: true,
  ...(input.redirects === undefined ? {} : { redirects: input.redirects }),
});

const fetchFrom = (
  handler: (url: string, init?: BunFetchRequestInit) => Response | Promise<Response>,
): typeof fetch =>
  Object.assign(
    async (input: Parameters<typeof fetch>[0], init?: BunFetchRequestInit) => handler(String(input), init),
    { preconnect: fetch.preconnect },
  );

const requestWith = (
  url: string,
  input: {
    readonly fetch?: typeof fetch;
    readonly direct?: DirectHttpTransport;
    readonly lookup?: (hostname: string) => Promise<ReadonlyArray<string>>;
    readonly trust?: ResolvedNetworkTrust;
    readonly redactionTokens?: ReadonlyArray<string>;
    readonly redirect?: "follow" | "manual" | "error";
  } = {},
) => {
  const program = Effect.gen(function* () {
    const client = yield* HttpClient.HttpClient;
    const response = yield* client.get(url);
    return { status: response.status, text: yield* response.text };
  });
  const layer = layerWith({
    env: {},
    ...(input.fetch === undefined ? {} : { fetch: input.fetch }),
    ...(input.direct === undefined ? {} : { direct: input.direct }),
    ...(input.lookup === undefined ? {} : { lookup: input.lookup }),
  });
  const withTrust =
    input.trust === undefined ? program : program.pipe(Effect.provideService(NetworkTrust, input.trust));
  const policy = {
    ...(input.redactionTokens === undefined ? {} : { redactionTokens: input.redactionTokens }),
    ...(input.redirect === undefined ? {} : { redirect: input.redirect }),
  } satisfies RequestPolicyShape;
  const provided =
    input.redactionTokens === undefined && input.redirect === undefined
      ? withTrust
      : withTrust.pipe(Effect.provideService(RequestPolicy, policy));
  return Effect.runPromiseExit(provided.pipe(Effect.provide(layer)));
};

const failureCause = (exit: Exit.Exit<unknown, unknown>): unknown => {
  if (Exit.isSuccess(exit)) throw new Error("expected the request to fail");
  const failure = Cause.squash(exit.cause);
  if (!(failure instanceof Error) || !("reason" in failure)) return failure;
  const reason: unknown = failure.reason;
  return reason !== null && typeof reason === "object" && "cause" in reason ? reason.cause : reason;
};

test.each(["127.0.0.1", "::1", "::ffff:127.0.0.1", "0.0.0.0"])(
  "rejects a remote redirect to a hostname resolving to loopback %s",
  async (address) => {
    // Given a direct mock origin and a redirect hostname resolving to loopback.
    const calls: string[] = [];
    let lookups = 0;
    const fetchImpl = fetchFrom((url) => {
      calls.push(url);
      return url === "http://remote.test/"
        ? new Response(null, { status: 302, headers: { location: "http://rebind.test/" } })
        : new Response("must not be fetched");
    });
    // When the client follows the redirect.
    const exit = await requestWith("http://remote.test/", {
      fetch: fetchImpl,
      lookup: async (hostname) => {
        lookups += 1;
        if (hostname === "remote.test") return ["93.184.216.34"];
        expect(hostname).toBe("rebind.test");
        return [address];
      },
      trust: trustWith(),
    });
    // Then DNS-resolved loopback is rejected before any connection to the target.
    expect(failureCause(exit)).toMatchObject({
      _tag: "RedirectError",
      message: "remote redirect to loopback forbidden",
      reason: "loopback",
      targetHost: "rebind.test",
    });
    expect(calls).toEqual(["http://remote.test/"]);
    expect(lookups).toBe(2);
  },
);

test.each(["localhost", "sub.localhost", "0.0.0.0", "[::]"])(
  "rejects a remote redirect to lexical loopback host %s without DNS",
  async (host) => {
    // Given a redirect to a lexically local host.
    const calls: string[] = [];
    const lookups: string[] = [];
    const fetchImpl = fetchFrom((url) => {
      calls.push(url);
      return new Response(null, { status: 302, headers: { location: `http://${host}/` } });
    });
    // When the client follows it with a lookup that must not resolve the lexical target.
    const exit = await requestWith("http://remote.test/", {
      fetch: fetchImpl,
      lookup: async (hostname) => {
        lookups.push(hostname);
        if (hostname === "remote.test") return ["93.184.216.34"];
        throw new Error("lexical loopback must not resolve DNS");
      },
      trust: trustWith(),
    });
    // Then the redirect is rejected before connecting.
    expect(failureCause(exit)).toMatchObject({
      _tag: "RedirectError",
      message: "remote redirect to loopback forbidden",
      reason: "loopback",
      targetHost: host,
    });
    expect(calls).toEqual(["http://remote.test/"]);
    expect(lookups).toEqual(["remote.test"]);
  },
);

test.each([
  { host: "metadata.internal", address: "169.254.169.254" },
  { host: "linklocal.internal", address: "fe80::1" },
])("rejects redirect to $host resolving to link-local even when allowlisted", async ({ host, address }) => {
  // Given a redirect to a name resolving to a link-local address that is also listed.
  const calls: string[] = [];
  const fetchImpl = fetchFrom((url) => {
    calls.push(url);
    return new Response(null, { status: 302, headers: { location: `http://${host}/latest` } });
  });
  // When the client follows it.
  const exit = await requestWith("http://remote.test/", {
    fetch: fetchImpl,
    lookup: async (hostname) => (hostname === "remote.test" ? ["93.184.216.34"] : [address]),
    trust: trustWith({ redirects: { allowPrivateHosts: [host, address] } }),
  });
  // Then link-local stays forbidden regardless of the private-host allowlist.
  expect(failureCause(exit)).toMatchObject({
    _tag: "RedirectError",
    message: "remote redirect to link-local address forbidden",
    reason: "link-local",
    targetHost: host,
  });
  expect(calls).toEqual(["http://remote.test/"]);
});

test.each(["10.0.0.5", "192.168.1.10", "fd00::1"])(
  "rejects a remote redirect to a hostname resolving to private %s by default",
  async (address) => {
    // Given a redirect to a mirror resolving to a private address with no allowlist.
    const calls: string[] = [];
    const fetchImpl = fetchFrom((url) => {
      calls.push(url);
      return new Response(null, { status: 302, headers: { location: "http://mirror.internal/" } });
    });
    // When the client follows it.
    const exit = await requestWith("http://remote.test/", {
      fetch: fetchImpl,
      lookup: async (hostname) => (hostname === "remote.test" ? ["93.184.216.34"] : [address]),
      trust: trustWith(),
    });
    // Then the private redirect is refused and its remediation names the allowlist.
    const cause = failureCause(exit);
    expect(cause).toMatchObject({
      _tag: "RedirectError",
      message: "remote redirect to private address forbidden",
      reason: "private",
      targetHost: "mirror.internal",
      remediation: expect.stringContaining("outboundRedirects.allowPrivateHosts"),
    });
    expect(calls).toEqual(["http://remote.test/"]);
  },
);

test.each(["10.0.0.5", "[fd00::1]"])(
  "rejects a remote redirect to lexical private IP literal %s from a public origin",
  async (host) => {
    // Given a public origin redirecting to a private IP literal.
    const calls: string[] = [];
    const lookups: string[] = [];
    const fetchImpl = fetchFrom((url) => {
      calls.push(url);
      return new Response(null, { status: 302, headers: { location: `http://${host}/` } });
    });
    // When the client follows it.
    const exit = await requestWith("http://remote.test/", {
      fetch: fetchImpl,
      lookup: async (hostname) => {
        lookups.push(hostname);
        if (hostname === "remote.test") return ["93.184.216.34"];
        throw new Error("literal redirect targets must not resolve DNS");
      },
      trust: trustWith(),
    });
    // Then the private literal is refused with allowlist remediation.
    expect(failureCause(exit)).toMatchObject({
      _tag: "RedirectError",
      message: "remote redirect to private address forbidden",
      reason: "private",
      targetHost: host,
      remediation: expect.stringContaining("outboundRedirects.allowPrivateHosts"),
    });
    expect(calls).toEqual(["http://remote.test/"]);
    expect(lookups).toEqual(["remote.test"]);
  },
);

test.each([
  {
    label: "rejects",
    targetLookup: async (): Promise<ReadonlyArray<string>> => {
      throw new Error("DNS lookup failed for redirect target");
    },
  },
  {
    label: "empty",
    targetLookup: async (): Promise<ReadonlyArray<string>> => [],
  },
])("surfaces lookup that $label the redirect host as a transport error", async ({ targetLookup }) => {
  // Given a redirect target whose DNS lookup fails or yields no addresses.
  const calls: string[] = [];
  const fetchImpl = fetchFrom((url) => {
    calls.push(url);
    return new Response(null, { status: 302, headers: { location: "http://missing.internal/" } });
  });
  // When the client follows it.
  const exit = await requestWith("http://remote.test/", {
    fetch: fetchImpl,
    lookup: async (hostname) => (hostname === "remote.test" ? ["93.184.216.34"] : targetLookup()),
    trust: trustWith(),
  });
  // Then the failure is a transport error rather than a silently admitted hop.
  expect(Exit.isFailure(exit)).toBe(true);
  expect(failureCause(exit)).not.toMatchObject({ _tag: "RedirectError" });
  expect(failureCause(exit)).toBeInstanceOf(Error);
  expect(calls).toEqual(["http://remote.test/"]);
});

test("allows an exact allowlisted private mirror and refuses its redirect to another private host", async () => {
  // Given a public origin redirecting to an allowlisted mirror that redirects to an unlisted private host.
  const calls: string[] = [];
  const fetchImpl = fetchFrom((url) => {
    calls.push(url);
    if (url === "http://remote.test/")
      return new Response(null, { status: 302, headers: { location: "http://mirror.internal/" } });
    if (url === "http://mirror.internal/")
      return new Response(null, { status: 302, headers: { location: "http://other.internal/" } });
    return new Response("unexpected fetch");
  });
  const addresses = new Map([
    ["remote.test", ["93.184.216.34"]],
    ["mirror.internal", ["10.0.0.5"]],
    ["other.internal", ["192.168.1.10"]],
  ]);
  // When the client follows the first hop and then the second.
  const exit = await requestWith("http://remote.test/", {
    fetch: fetchImpl,
    lookup: async (hostname) => addresses.get(hostname) ?? [],
    trust: trustWith({ redirects: { allowPrivateHosts: ["MIRROR.INTERNAL"] } }),
  });
  // Then the allowlisted mirror stays a public-locality hop and cannot chain to another private host.
  expect(failureCause(exit)).toMatchObject({
    _tag: "RedirectError",
    message: "remote redirect to private address forbidden",
    reason: "private",
    targetHost: "other.internal",
    remediation: expect.stringContaining("outboundRedirects.allowPrivateHosts"),
  });
  expect(calls).toEqual(["http://remote.test/", "http://mirror.internal/"]);
});

test("allows a public redirect to an exact allowlisted private mirror", async () => {
  // Given an allowlisted mirror reachable directly.
  const calls: string[] = [];
  const fetchImpl = fetchFrom((url) => {
    calls.push(url);
    return url === "http://remote.test/"
      ? new Response(null, { status: 302, headers: { location: "http://mirror.internal./package" } })
      : new Response("mirror-ok", { status: 200 });
  });
  // When the client follows the redirect.
  const exit = await requestWith("http://remote.test/", {
    fetch: fetchImpl,
    lookup: async (hostname) => (hostname === "remote.test" ? ["93.184.216.34"] : ["10.0.0.5"]),
    trust: trustWith({ redirects: { allowPrivateHosts: ["Mirror.Internal"] } }),
  });
  // Then exact case-insensitive matching allows it.
  expect(Exit.isSuccess(exit)).toBe(true);
  if (Exit.isSuccess(exit)) expect(exit.value).toEqual({ status: 200, text: "mirror-ok" });
  expect(calls).toEqual(["http://remote.test/", "http://mirror.internal./package"]);
});

test("allows private-to-private literal redirects from a private initial hop", async () => {
  // Given a direct private IP literal redirecting to another private IP literal.
  const calls: string[] = [];
  const fetchImpl = fetchFrom((url) => {
    calls.push(url);
    return url === "http://10.0.0.5/start"
      ? new Response(null, { status: 302, headers: { location: "http://10.0.0.6/next" } })
      : new Response("private-ok", { status: 200 });
  });
  // When the client follows the redirect without any allowlist.
  const exit = await requestWith("http://10.0.0.5/start", {
    fetch: fetchImpl,
    lookup: async () => {
      throw new Error("literal redirect targets must not resolve DNS");
    },
    trust: trustWith(),
  });
  // Then the private-direct locality permits the private target.
  expect(Exit.isSuccess(exit)).toBe(true);
  if (Exit.isSuccess(exit)) expect(exit.value).toEqual({ status: 200, text: "private-ok" });
  expect(calls).toEqual(["http://10.0.0.5/start", "http://10.0.0.6/next"]);
});

test("allows same-host loopback redirects with mock fetch and lookup", async () => {
  // Given a loopback-resolving hostname redirecting to a sibling name on the same loopback address.
  const calls: string[] = [];
  const fetchImpl = fetchFrom((url) => {
    calls.push(url);
    return url === "http://app.lndo.site/"
      ? new Response(null, { status: 301, headers: { location: "http://sibling.lndo.site/" } })
      : new Response("loopback-ok", { status: 200 });
  });
  // When the client follows the redirect.
  const exit = await requestWith("http://app.lndo.site/", {
    fetch: fetchImpl,
    lookup: async () => ["127.0.0.1"],
    trust: trustWith(),
  });
  // Then the loopback locality permits the hop.
  expect(Exit.isSuccess(exit)).toBe(true);
  if (Exit.isSuccess(exit)) expect(exit.value).toEqual({ status: 200, text: "loopback-ok" });
  expect(calls).toEqual(["http://app.lndo.site/", "http://sibling.lndo.site/"]);
});

test("allows an https redirect on a loopback-resolving name through pinned direct dials", async () => {
  // Given a loopback-resolving app hostname redirecting from http to https.
  const dialed: { readonly url: string; readonly address: string | undefined }[] = [];
  const direct: DirectHttpTransport = async (url, init) => {
    dialed.push({ url: url.href, address: init.connectionAddress });
    init.onConnect?.(init.connectionAddress);
    return url.protocol === "https:"
      ? new Response("https-ok", { status: 200 })
      : new Response(null, { status: 301, headers: { location: "https://app.lndo.site/" } });
  };
  // When the client follows the redirect through the pinned direct transport.
  const exit = await requestWith("http://app.lndo.site/", {
    fetch: fetchFrom(() => new Response("fetch must not run")),
    direct,
    lookup: async () => ["127.0.0.1"],
    trust: trustWith(),
  });
  // Then the initial hop dials the validated loopback address and the redirect stays on loopback.
  expect(Exit.isSuccess(exit)).toBe(true);
  if (Exit.isSuccess(exit)) expect(exit.value).toEqual({ status: 200, text: "https-ok" });
  expect(dialed).toEqual([
    { url: "http://app.lndo.site/", address: "127.0.0.1" },
    { url: "https://app.lndo.site/", address: "127.0.0.1" },
  ]);
});

test("allows private-network hostname redirects to another private host", async () => {
  // Given a private-network hostname redirecting to another host in the same network.
  const calls: string[] = [];
  const fetchImpl = fetchFrom((url) => {
    calls.push(url);
    return url === "http://pkg.corp.internal/"
      ? new Response(null, { status: 302, headers: { location: "http://cdn.corp.internal/" } })
      : new Response("corp-ok", { status: 200 });
  });
  // When the client follows the redirect.
  const exit = await requestWith("http://pkg.corp.internal/", {
    fetch: fetchImpl,
    lookup: async (hostname) => (hostname === "pkg.corp.internal" ? ["10.1.2.3"] : ["10.1.2.4"]),
    trust: trustWith(),
  });
  // Then the private-direct locality permits the private target.
  expect(Exit.isSuccess(exit)).toBe(true);
  if (Exit.isSuccess(exit)) expect(exit.value).toEqual({ status: 200, text: "corp-ok" });
  expect(calls).toEqual(["http://pkg.corp.internal/", "http://cdn.corp.internal/"]);
});

test("establishes private-direct locality from the hop-0 pinned dial address", async () => {
  // Given a private-network hostname served by a pinned direct dial.
  const direct: DirectHttpTransport = async (url, init) => {
    init.onConnect?.(init.connectionAddress);
    return url.hostname === "pkg.corp.internal"
      ? new Response(null, { status: 302, headers: { location: "http://cdn.corp.internal/" } })
      : new Response("corp-direct-ok", { status: 200 });
  };
  // When the client follows a redirect to another private host.
  const exit = await requestWith("http://pkg.corp.internal/", {
    fetch: fetchFrom(() => new Response("fetch must not run")),
    direct,
    lookup: async (hostname) => (hostname === "pkg.corp.internal" ? ["10.1.2.3"] : ["10.1.2.4"]),
    trust: trustWith(),
  });
  // Then the connected private address establishes private-direct rather than public.
  expect(Exit.isSuccess(exit)).toBe(true);
  if (Exit.isSuccess(exit)) expect(exit.value).toEqual({ status: 200, text: "corp-direct-ok" });
});

test.each([
  { location: "http://127.0.0.1/", reason: "loopback", targetHost: "127.0.0.1" },
  { location: "http://169.254.169.254/", reason: "link-local", targetHost: "169.254.169.254" },
])("refuses a private-network hostname redirect to $location", async ({ location, reason, targetHost }) => {
  // Given a private-network origin redirecting to a loopback or link-local literal.
  const fetchImpl = fetchFrom(() => new Response(null, { status: 302, headers: { location } }));
  // When the client follows the redirect.
  const exit = await requestWith("http://pkg.corp.internal/", {
    fetch: fetchImpl,
    lookup: async () => ["10.1.2.3"],
    trust: trustWith(),
  });
  // Then the local literal is refused from a private-direct origin.
  expect(failureCause(exit)).toMatchObject({
    _tag: "RedirectError",
    reason,
    targetHost,
  });
});

test("refuses a hop-0 redirect to loopback when a hostile host resolved mixed public and loopback addresses", async () => {
  // Given a hostile hostname resolving to both public and loopback addresses, with the public peer answering.
  const dialed: Array<string | undefined> = [];
  const direct: DirectHttpTransport = async (_url, init) => {
    dialed.push(init.connectionAddress);
    init.onConnect?.(init.connectionAddress);
    return new Response(null, { status: 302, headers: { location: "http://127.0.0.1/" } });
  };
  // When the client dials the validated address list and follows the redirect.
  const exit = await requestWith("http://rebind.test/", {
    fetch: fetchFrom(() => new Response("fetch must not run")),
    direct,
    lookup: async () => ["1.2.3.4", "127.0.0.1"],
    trust: trustWith(),
  });
  // Then the connected public peer keeps public locality and the loopback redirect is refused.
  expect(failureCause(exit)).toMatchObject({
    _tag: "RedirectError",
    message: "remote redirect to loopback forbidden",
    reason: "loopback",
    targetHost: "127.0.0.1",
  });
  expect(dialed).toEqual(["1.2.3.4"]);
});

test("refuses a loopback-to-public-to-loopback redirect chain", async () => {
  // Given a loopback-resolving origin redirecting through a public host back to loopback.
  const calls: string[] = [];
  const addresses = new Map([
    ["app.lndo.site", ["127.0.0.1"]],
    ["remote.test", ["93.184.216.34"]],
  ]);
  const fetchImpl = fetchFrom((url) => {
    calls.push(url);
    if (url === "http://app.lndo.site/")
      return new Response(null, { status: 302, headers: { location: "http://remote.test/" } });
    if (url === "http://remote.test/")
      return new Response(null, { status: 302, headers: { location: "http://127.0.0.1/" } });
    return new Response("unexpected");
  });
  // When the client follows both redirects.
  const exit = await requestWith("http://app.lndo.site/", {
    fetch: fetchImpl,
    lookup: async (hostname) => addresses.get(hostname) ?? [],
    trust: trustWith(),
  });
  // Then returning from public locality to loopback is refused.
  expect(failureCause(exit)).toMatchObject({
    _tag: "RedirectError",
    message: "remote redirect to loopback forbidden",
    reason: "loopback",
    targetHost: "127.0.0.1",
  });
  expect(calls).toEqual(["http://app.lndo.site/", "http://remote.test/"]);
});

test("follows a same-host redirect on a loopback-resolving name through the real direct transport", async () => {
  // Given a real loopback server reachable through a hostname that resolves to 127.0.0.1.
  let port = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request) => {
      const path = new URL(request.url).pathname;
      return path === "/start"
        ? new Response(null, {
            status: 302,
            headers: { location: `http://app.lndo.site:${port}/ok` },
          })
        : new Response("ok", { status: 200 });
    },
  });
  if (server.port === undefined) throw new Error("expected a bound server port");
  port = server.port;
  const lookups: string[] = [];
  try {
    // When the client requests the hostname and follows the same-host redirect.
    const exit = await requestWith(`http://app.lndo.site:${port}/start`, {
      lookup: async (hostname) => {
        lookups.push(hostname);
        return hostname === "app.lndo.site" ? ["127.0.0.1"] : ["192.0.2.1"];
      },
    });
    // Then both hops dial the validated loopback address with the original Host header and succeed.
    expect(Exit.isSuccess(exit)).toBe(true);
    if (Exit.isSuccess(exit)) expect(exit.value).toEqual({ status: 200, text: "ok" });
    expect(lookups).toEqual(["app.lndo.site", "app.lndo.site"]);
  } finally {
    server.stop(true);
  }
});

test.each(["127.0.0.1", "10.0.0.5"])(
  "allows a direct request to a hostname resolving to %s without redirect checks",
  async (address) => {
    // Given a mock transport and a hostname that would resolve to a local address.
    const calls: string[] = [];
    let lookups = 0;
    const fetchImpl = fetchFrom((url) => {
      calls.push(url);
      return new Response("direct-ok", { status: 200 });
    });
    // When the client requests it without any redirect.
    const exit = await requestWith("http://internal.test/", {
      fetch: fetchImpl,
      lookup: async () => {
        lookups += 1;
        return [address];
      },
      trust: trustWith(),
    });
    // Then the initial hostname locality is resolved and the direct request is admitted without redirect checks.
    expect(Exit.isSuccess(exit)).toBe(true);
    if (Exit.isSuccess(exit)) expect(exit.value).toEqual({ status: 200, text: "direct-ok" });
    expect(calls).toEqual(["http://internal.test/"]);
    expect(lookups).toBe(1);
  },
);

test("redirect: manual performs no DNS lookup for the initial hostname", async () => {
  // Given a manual redirect request to a hostname whose lookup would return loopback.
  let lookups = 0;
  const fetchImpl = fetchFrom(
    () => new Response(null, { status: 302, headers: { location: "http://127.0.0.1/" } }),
  );
  // When the client returns the redirect response without following it.
  const exit = await requestWith("http://internal.test/", {
    fetch: fetchImpl,
    lookup: async () => {
      lookups += 1;
      return ["127.0.0.1"];
    },
    redirect: "manual",
    trust: trustWith(),
  });
  // Then hop 0 is not resolved or pinned.
  expect(Exit.isSuccess(exit)).toBe(true);
  if (Exit.isSuccess(exit)) expect(exit.value.status).toBe(302);
  expect(lookups).toBe(0);
});

test("a proxied remote redirect to a named host skips host DNS and uses the proxy", async () => {
  // Given a proxied origin redirecting to a named host.
  const calls: { readonly url: string; readonly proxy: unknown }[] = [];
  let lookups = 0;
  const fetchImpl = fetchFrom((url, init) => {
    calls.push({ url, proxy: init?.proxy });
    return url === "http://remote.test/"
      ? new Response(null, { status: 302, headers: { location: "http://mirror.internal/" } })
      : new Response("proxied-ok", { status: 200 });
  });
  // When the client follows the redirect with an explicit proxy.
  const exit = await requestWith("http://remote.test/", {
    fetch: fetchImpl,
    lookup: async () => {
      lookups += 1;
      return [];
    },
    trust: trustWith({ proxy: { http: "http://proxy.test:3128", noProxy: [] } }),
  });
  // Then the name is left to the proxy, without host DNS resolution.
  expect(Exit.isSuccess(exit)).toBe(true);
  if (Exit.isSuccess(exit)) expect(exit.value).toEqual({ status: 200, text: "proxied-ok" });
  expect(lookups).toBe(0);
  expect(calls).toEqual([
    { url: "http://remote.test/", proxy: { url: "http://proxy.test:3128", respectNoProxy: false } },
    { url: "http://mirror.internal/", proxy: { url: "http://proxy.test:3128", respectNoProxy: false } },
  ]);
});

test.each(["127.0.0.1", "localhost"])(
  "a proxied remote redirect to %s is still rejected locally",
  async (host) => {
    // Given a proxied redirect to a lexical loopback host.
    const calls: string[] = [];
    const fetchImpl = fetchFrom((url) => {
      calls.push(url);
      return new Response(null, { status: 302, headers: { location: `http://${host}/` } });
    });
    let lookups = 0;
    // When the client follows it.
    const exit = await requestWith("http://remote.test/", {
      fetch: fetchImpl,
      lookup: async () => {
        lookups += 1;
        return ["127.0.0.1"];
      },
      trust: trustWith({ proxy: { http: "http://proxy.test:3128", noProxy: [] } }),
    });
    // Then the lexical loopback guard rejects before any proxy request or DNS lookup.
    expect(failureCause(exit)).toMatchObject({
      _tag: "RedirectError",
      message: "remote redirect to loopback forbidden",
      reason: "loopback",
      targetHost: host,
    });
    expect(calls).toEqual(["http://remote.test/"]);
    expect(lookups).toBe(0);
  },
);

test("pins a direct redirect dial to the validated IP address", async () => {
  // Given a loopback origin redirecting to a hostname whose lookup is validated once.
  const target = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request) => new Response(`${request.headers.get("host")} ${new URL(request.url).pathname}`),
  });
  const origin = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () =>
      new Response(null, { status: 302, headers: { location: `http://rebind.test:${target.port}/final` } }),
  });
  const lookups: string[] = [];
  try {
    // When following the redirect through the default real transport.
    const exit = await requestWith(origin.url.href, {
      lookup: async (hostname) => {
        lookups.push(hostname);
        return lookups.length === 1 ? ["127.0.0.1"] : ["192.0.2.1"];
      },
    });
    // Then the second hop dials the validated IP with the original Host header and never re-resolves DNS.
    expect(Exit.isSuccess(exit)).toBe(true);
    if (Exit.isSuccess(exit))
      expect(exit.value).toEqual({ status: 200, text: `rebind.test:${target.port} /final` });
    expect(lookups).toEqual(["rebind.test"]);
  } finally {
    origin.stop(true);
    target.stop(true);
  }
});

test("falls back across validated candidate addresses when a pinned dial fails", async () => {
  // Given a redirect whose lookup returns two validated loopback addresses.
  const dialed: { readonly address: string | undefined; readonly host: string | null }[] = [];
  const fetchImpl = fetchFrom(
    () => new Response(null, { status: 302, headers: { location: "http://dual.test/" } }),
  );
  const direct: DirectHttpTransport = async (_url, init) => {
    dialed.push({ address: init.connectionAddress, host: init.headers.get("host") });
    if (init.connectionAddress === "127.0.0.2") throw new Error("first address refused");
    return new Response("fallback-ok", { status: 200 });
  };
  // When the client follows the redirect with pinned direct dials.
  const exit = await requestWith("http://127.0.0.1/start", {
    fetch: fetchImpl,
    direct,
    lookup: async () => ["127.0.0.2", "127.0.0.1"],
  });
  // Then it tries each validated address in order and preserves the Host header on each dial.
  expect(Exit.isSuccess(exit)).toBe(true);
  if (Exit.isSuccess(exit)) expect(exit.value).toEqual({ status: 200, text: "fallback-ok" });
  expect(dialed).toEqual([
    { address: "127.0.0.2", host: "dual.test" },
    { address: "127.0.0.1", host: "dual.test" },
  ]);
});

test("rejects a malformed Location header with RedirectError", async () => {
  const fetchImpl = fetchFrom(
    () => new Response(null, { status: 302, headers: { location: "http://[bad" } }),
  );
  const exit = await requestWith("http://remote.test/", { fetch: fetchImpl, trust: trustWith() });
  const cause = failureCause(exit);
  expect(cause).toMatchObject({
    _tag: "RedirectError",
    message: "malformed redirect target",
    reason: "malformed",
    urlOrigin: "http://remote.test",
  });
  if (cause !== null && typeof cause === "object") expect("targetHost" in cause).toBe(false);
});

test("records hostname-only targetHost for private redirects with a path and query", async () => {
  const fetchImpl = fetchFrom(
    () =>
      new Response(null, {
        status: 302,
        headers: { location: "http://mirror.internal/secret/path?token=secret#fragment" },
      }),
  );
  const exit = await requestWith("http://remote.test/", {
    fetch: fetchImpl,
    lookup: async (hostname) => (hostname === "remote.test" ? ["93.184.216.34"] : ["10.0.0.5"]),
    trust: trustWith(),
  });
  expect(failureCause(exit)).toMatchObject({
    _tag: "RedirectError",
    reason: "private",
    targetHost: "mirror.internal",
  });
});

test("redacts RedirectError origin and target host with request redaction tokens", async () => {
  // Given a private redirect whose origin and target contain caller-supplied secrets.
  const fetchImpl = fetchFrom(
    () =>
      new Response(null, {
        status: 302,
        headers: { location: "http://mirror-secret.internal/pkg" },
      }),
  );
  // When the request follows it with matching redaction tokens.
  const exit = await requestWith("http://origin-secret.test/", {
    fetch: fetchImpl,
    lookup: async (hostname) => (hostname === "origin-secret.test" ? ["93.184.216.34"] : ["10.0.0.5"]),
    trust: trustWith(),
    redactionTokens: ["origin-secret", "mirror-secret"],
  });
  // Then the RedirectError fields are redacted before the error leaves the client.
  const cause = failureCause(exit);
  expect(cause).toMatchObject({
    _tag: "RedirectError",
    reason: "private",
    urlOrigin: expect.stringContaining("[redacted]"),
    targetHost: expect.stringContaining("[redacted]"),
  });
  const serialized = JSON.stringify(cause);
  expect(serialized).not.toContain("origin-secret");
  expect(serialized).not.toContain("mirror-secret");
});

test.each([
  { location: "http://[64:ff9b::a9fe:a9fe]/", reason: "link-local", targetHost: "[64:ff9b::a9fe:a9fe]" },
  { location: "http://[2002:7f00:1::1]/", reason: "loopback", targetHost: "[2002:7f00:1::1]" },
])(
  "rejects a public redirect to IPv4-embedding IPv6 target $location as $reason",
  async ({ location, reason, targetHost }) => {
    // Given a public origin redirecting to an IPv6 transition address embedding a local IPv4 address.
    const fetchImpl = fetchFrom(() => new Response(null, { status: 302, headers: { location } }));
    // When the client follows the redirect.
    const exit = await requestWith("http://remote.test/", { fetch: fetchImpl, trust: trustWith() });
    // Then the target is refused before connecting with the embedded IPv4 class.
    expect(failureCause(exit)).toMatchObject({
      _tag: "RedirectError",
      reason,
      targetHost,
    });
  },
);

test.each([
  { location: "http://user:pass@remote.test/path", reason: "credentials", targetHost: "remote.test" },
  { location: "ftp://remote.test/artifact", reason: "policy", targetHost: "remote.test" },
])(
  "classifies unsupported redirect target $location as $reason",
  async ({ location, reason, targetHost }) => {
    const fetchImpl = fetchFrom(() => new Response(null, { status: 302, headers: { location } }));
    const exit = await requestWith("http://remote.test/", { fetch: fetchImpl, trust: trustWith() });
    expect(failureCause(exit)).toMatchObject({
      _tag: "RedirectError",
      message: "unsupported redirect target",
      reason,
      targetHost,
    });
  },
);

test("matches canonical IPv6 allowPrivateHosts entries against compressed URLs", async () => {
  const calls: string[] = [];
  const fetchImpl = fetchFrom((url) => {
    calls.push(url);
    return url === "http://remote.test/"
      ? new Response(null, { status: 302, headers: { location: "http://[fd00::1]/pkg" } })
      : new Response("v6-ok", { status: 200 });
  });
  const exit = await requestWith("http://remote.test/", {
    fetch: fetchImpl,
    trust: trustWith({ redirects: { allowPrivateHosts: ["fd00:0000:0000:0000::1"] } }),
  });
  expect(Exit.isSuccess(exit)).toBe(true);
  if (Exit.isSuccess(exit)) expect(exit.value).toEqual({ status: 200, text: "v6-ok" });
  expect(calls).toEqual(["http://remote.test/", "http://[fd00::1]/pkg"]);
});

test("updates hop locality from the candidate address that actually answered", async () => {
  const dialed: string[] = [];
  const fetchImpl = fetchFrom(
    () => new Response(null, { status: 302, headers: { location: "http://dual.test/hop1" } }),
  );
  const direct: DirectHttpTransport = async (_url, init) => {
    dialed.push(init.connectionAddress ?? "none");
    if (init.connectionAddress === "127.0.0.2") throw new Error("loopback refused");
    init.onConnect?.(init.connectionAddress);
    return new Response(null, { status: 302, headers: { location: "http://127.0.0.1/secret" } });
  };
  const exit = await requestWith("http://127.0.0.1/start", {
    fetch: fetchImpl,
    direct,
    lookup: async () => ["127.0.0.2", "198.51.100.10"],
  });
  expect(failureCause(exit)).toMatchObject({
    _tag: "RedirectError",
    message: "remote redirect to loopback forbidden",
  });
  expect(dialed).toEqual(["127.0.0.2", "198.51.100.10"]);
});

test("keeps private-direct locality when a loopback origin redirects through private hops", async () => {
  const calls: string[] = [];
  const fetchImpl = fetchFrom((url) => {
    calls.push(url);
    if (url === "http://127.0.0.1/start")
      return new Response(null, { status: 302, headers: { location: "http://10.0.0.5/hop1" } });
    if (url === "http://10.0.0.5/hop1")
      return new Response(null, { status: 302, headers: { location: "http://10.0.0.6/hop2" } });
    return new Response("chain-ok", { status: 200 });
  });
  const exit = await requestWith("http://127.0.0.1/start", { fetch: fetchImpl, trust: trustWith() });
  expect(Exit.isSuccess(exit)).toBe(true);
  if (Exit.isSuccess(exit)) expect(exit.value).toEqual({ status: 200, text: "chain-ok" });
  expect(calls).toEqual(["http://127.0.0.1/start", "http://10.0.0.5/hop1", "http://10.0.0.6/hop2"]);
});

test("preserves redirected response.url on pinned direct redirect hops", async () => {
  const target = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response("git-discovery-ok", { status: 200 }),
  });
  const origin = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () =>
      new Response(null, {
        status: 302,
        headers: { location: `http://moved.test:${target.port}/repo.git/info/refs` },
      }),
  });
  try {
    const finalUrl = await Effect.runPromise(
      Effect.gen(function* () {
        const client = yield* HttpClient.HttpClient;
        const response = yield* client.get(origin.url.href);
        yield* response.text;
        return response.url;
      }).pipe(Effect.provide(layerWith({ lookup: async () => ["127.0.0.1"], env: {} }))),
    );
    expect(finalUrl).toBe(`http://moved.test:${target.port}/repo.git/info/refs`);
  } finally {
    origin.stop(true);
    target.stop(true);
  }
});

test("injected fetch without lookup or direct follows fictional host redirects while keeping lexical guards", async () => {
  // Given an injected fetch double with no direct transport or lookup override.
  const calls: string[] = [];
  const fetchImpl = fetchFrom((url) => {
    calls.push(url);
    if (url === "https://recipes.example.test/archive.tgz")
      return new Response(null, {
        status: 302,
        headers: { location: "https://mirror.example.test/archive.tgz" },
      });
    if (url === "https://blocked.example.test/start")
      return new Response(null, { status: 302, headers: { location: "https://127.0.0.1/secret" } });
    return new Response("tarball-ok", { status: 200 });
  });
  // When it follows a redirect to a fictional hostname, real OS DNS is not queried.
  const allowed = await requestWith("https://recipes.example.test/archive.tgz", { fetch: fetchImpl });
  expect(Exit.isSuccess(allowed)).toBe(true);
  if (Exit.isSuccess(allowed)) expect(allowed.value).toEqual({ status: 200, text: "tarball-ok" });
  expect(calls).toEqual([
    "https://recipes.example.test/archive.tgz",
    "https://mirror.example.test/archive.tgz",
  ]);
  // And lexical loopback refusal still runs before fetching the target.
  const blocked = await requestWith("https://blocked.example.test/start", { fetch: fetchImpl });
  expect(failureCause(blocked)).toMatchObject({
    _tag: "RedirectError",
    reason: "loopback",
    targetHost: "127.0.0.1",
  });
});
