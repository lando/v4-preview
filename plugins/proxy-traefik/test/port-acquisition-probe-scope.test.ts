import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { DEFAULT_BACKEND_HTTPS_TRY_LIST, DEFAULT_BACKEND_HTTP_TRY_LIST } from "../src/port-acquisition.ts";
import { config, direct, fallback, fixture, router } from "./port-acquisition-fixture.ts";

const lowPorts = { ...config, router: { ...router, httpPort: 781, httpsPort: 782 } };

const everyCandidate = (preferred: { readonly http: number; readonly https: number }) =>
  new Set([
    preferred.http,
    ...router.httpFallbacks,
    ...DEFAULT_BACKEND_HTTP_TRY_LIST,
    preferred.https,
    ...router.httpsFallbacks,
    ...DEFAULT_BACKEND_HTTPS_TRY_LIST,
  ]);

/** Each candidate once: the walk is the only probe pass. */
const expectOneWalk = (probed: readonly number[], candidates: Set<number>) => {
  expect(new Set(probed)).toEqual(candidates);
  expect(probed).toHaveLength(candidates.size);
};

const prepareOf = (f: ReturnType<typeof fixture>) => {
  const prepare = f.service.prepare;
  if (prepare === undefined) throw new Error("Traefik requires prepare");
  return prepare;
};

describe("router port probes on owned-pair reuse (#3112)", () => {
  test("reusing an owned fallback pair probes only that pair and the preferred ports", async () => {
    // Given
    const f = fixture();
    f.seed(fallback);
    // When
    await Effect.runPromise(prepareOf(f)(config));
    // Then
    expect(new Set(f.probedPorts)).toEqual(new Set([46080, 46081, 46443, 46444]));
    expect(f.ownershipRequests).toContainEqual([46081, 46444]);
    expect(await f.state()).toMatchObject({
      mode: "fallback",
      httpPort: 46081,
      httpsPort: 46444,
      fallbackReasons: { http: "retained", https: "retained" },
    });
  });

  test("a reused pair keeps reporting an occupied preferred port", async () => {
    // Given
    const f = fixture();
    f.seed(fallback);
    f.foreign.add(46080);
    // When
    await Effect.runPromise(prepareOf(f)(config));
    // Then
    expect(new Set(f.probedPorts)).toEqual(new Set([46080, 46081, 46443, 46444]));
    expect(await f.state()).toMatchObject({
      httpPort: 46081,
      httpsPort: 46444,
      fallbackReasons: { http: "occupied", https: "retained" },
    });
  });

  test("a first acquisition probes every candidate", async () => {
    // Given
    const f = fixture();
    // When
    await Effect.runPromise(prepareOf(f)(config));
    // Then
    expectOneWalk(f.probedPorts, everyCandidate({ http: 46080, https: 46443 }));
    expect(await f.state()).toMatchObject({ mode: "direct", httpPort: 46080, httpsPort: 46443 });
  });

  test("a persisted pair this router no longer owns falls back to probing every candidate", async () => {
    // Given
    const f = fixture();
    f.seed(direct);
    f.own.clear();
    f.foreign.add(46080);
    f.foreign.add(46443);
    // When
    await Effect.runPromise(prepareOf(f)(config));
    // Then
    expect(new Set(f.probedPorts)).toEqual(everyCandidate({ http: 46080, https: 46443 }));
    expect(await f.state()).toMatchObject({ mode: "fallback", httpPort: 46081, httpsPort: 46444 });
  });

  test("an explicit rescan probes every candidate even when the owned pair is reusable", async () => {
    // Given
    const f = fixture();
    f.seed(direct);
    // When
    await Effect.runPromise(Effect.scoped(f.service.setup(config, { reacquirePorts: true })));
    // Then
    expectOneWalk(f.probedPorts, everyCandidate({ http: 46080, https: 46443 }));
  });

  test("an engine change probes every candidate", async () => {
    // Given
    const f = fixture();
    await Effect.runPromise(prepareOf(f)(config));
    f.probedPorts.length = 0;
    f.changeEngine();
    // When
    await Effect.runPromise(prepareOf(f)(config));
    // Then
    expectOneWalk(f.probedPorts, everyCandidate({ http: 46080, https: 46443 }));
  });

  test("a refused publication of a reused pair retries over every candidate", async () => {
    // Given
    const f = fixture();
    f.seed({
      ...direct,
      httpPort: 781,
      httpsPort: 782,
      fingerprint: {
        http: [781, ...router.httpFallbacks],
        https: [782, ...router.httpsFallbacks],
        bindAddress: "127.0.0.1",
      },
    });
    f.stopRouter();
    f.refusePreferred();
    // When
    await Effect.runPromise(prepareOf(f)(lowPorts));
    // Then
    expect(new Set(f.probedPorts)).toEqual(everyCandidate({ http: 781, https: 782 }));
    expect(f.applied.map(({ httpPort, httpsPort }) => [httpPort, httpsPort])).toEqual([
      [781, 782],
      [46081, 46444],
    ]);
  });
});

describe("preferred-port holder lookup", () => {
  test("two prepares and setup verify the running router each time without reading /proc", async () => {
    const f = fixture("wsl");
    f.seed(direct);
    await Effect.runPromise(prepareOf(f)(config));
    await Effect.runPromise(prepareOf(f)(config));
    await Effect.runPromise(Effect.scoped(f.service.setup(config)));

    expect(f.ownershipRequests).toEqual(Array(3).fill([46080, 46443]));
    expect(f.applied).toEqual([]);
    expect(f.procReads).toEqual([]);
  });

  test("a failed provider check keeps the occupied ports and looks up both holders once", async () => {
    const f = fixture();
    f.seed(direct);
    f.failOwnership();

    await Effect.runPromise(prepareOf(f)(config));

    expect(f.procReads).toEqual(["/proc/net/tcp", "/proc/net/tcp6"]);
    expect(await f.state()).toMatchObject(fallback);
  });

  test("ownership of a stopped router is no proof of who listens on its ports", async () => {
    const f = fixture();
    f.seed(direct);
    f.stopRouter();
    await Effect.runPromise(prepareOf(f)(config));
    expect(f.procReads).toContain("/proc/net/tcp");
    expect(f.applied).toHaveLength(1);
  });

  test("a host-refused preferred port is never walked in /proc for its holder", async () => {
    // Given
    const f = fixture("linux", { hostDeniesPreferred: true });
    f.seed({
      ...fallback,
      fingerprint: {
        ...fallback.fingerprint,
        http: [781, ...router.httpFallbacks],
        https: [782, ...router.httpsFallbacks],
      },
      fallbackReasons: { http: "permission-denied", https: "permission-denied" },
    });
    // When
    await Effect.runPromise(prepareOf(f)(lowPorts));
    // Then
    expect(f.procReads).toEqual([]);
    expect(await f.state()).toMatchObject({
      httpPort: 46081,
      httpsPort: 46444,
      fallbackReasons: { http: "permission-denied", https: "permission-denied" },
    });
  });

  test("an occupied preferred port is still looked up for its holder", async () => {
    // Given
    const f = fixture();
    f.seed(fallback);
    f.foreign.add(46080);
    // When
    await Effect.runPromise(prepareOf(f)(config));
    // Then
    expect(f.procReads).toContain("/proc/net/tcp");
  });
});
