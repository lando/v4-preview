import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { common, config, direct, fallback, fixture, router } from "./port-acquisition-fixture.ts";

test("prepare starts the stopped owner of a reusable fallback pair", async () => {
  const f = fixture("win32");
  f.seed(fallback);
  f.stopRouter();
  const prepare = f.service.prepare;
  if (prepare === undefined) throw new Error("Traefik requires prepare");

  await Effect.runPromise(prepare(config));

  expect(f.applied.map(({ httpPort, httpsPort }) => [httpPort, httpsPort])).toEqual([[46081, 46444]]);
});

describe("router ownership-aware rescans", () => {
  for (const platform of ["linux", "win32"] as const) {
    test(`setup keeps owned HTTPS when HTTP preference changes on ${platform}`, async () => {
      // Given
      const f = fixture(platform);
      f.seed(direct);
      // When
      await Effect.runPromise(
        Effect.scoped(
          f.service.setup(
            {
              ...config,
              router: { ...router, httpPort: 46090 },
            },
            { reacquirePorts: true },
          ),
        ),
      );
      // Then
      expect(await f.state()).toMatchObject({
        mode: "direct",
        httpPort: 46090,
        httpsPort: 46443,
      });
      expect(f.applied).toMatchObject([{ httpPort: 46090, httpsPort: 46443 }]);
    });

    test(`setup keeps the same direct pair when its own router holds both ports on ${platform}`, async () => {
      // Given
      const f = fixture(platform);
      f.seed(direct);
      // When
      await Effect.runPromise(Effect.scoped(f.service.setup(config, { reacquirePorts: true })));
      // Then
      expect(await f.state()).toMatchObject({
        mode: "direct",
        httpPort: 46080,
        httpsPort: 46443,
      });
    });
  }

  test("explicit setup reclaims freed preferred ports when an owned fallback pair is still running", async () => {
    // Given
    const f = fixture("win32");
    f.seed(fallback);
    // When
    await Effect.runPromise(Effect.scoped(f.service.setup(config, { reacquirePorts: true })));
    // Then
    expect(await f.state()).toMatchObject(direct);
    expect(f.applied).toMatchObject([direct]);
  });

  test("setup ignores a legacy record and reclaims the owned first fallback pair when preferred ports remain occupied", async () => {
    const f = fixture();
    f.seed({ ...common, mode: "occupied-hop", httpPort: 46081, httpsPort: 46444 });
    f.foreign.add(46080);
    f.foreign.add(46443);
    expect(await f.state()).toBeUndefined();

    await Effect.runPromise(Effect.scoped(f.service.setup(config, { reacquirePorts: true })));

    const expected = {
      mode: "fallback",
      httpPort: 46081,
      httpsPort: 46444,
      fallbackReasons: { http: "occupied", https: "occupied" },
    };
    expect(await f.state()).toMatchObject(expected);
    expect(f.applied).toMatchObject([expected]);
  });

  test("setup reclaims an earlier fallback when the preferred port stays occupied", async () => {
    // Given
    const f = fixture("win32");
    f.seed({ ...fallback, httpPort: 46082, httpsPort: 46445 });
    f.foreign.add(46080);
    // When
    await Effect.runPromise(Effect.scoped(f.service.setup(config, { reacquirePorts: true })));
    // Then
    expect(await f.state()).toMatchObject({
      mode: "fallback",
      httpPort: 46081,
      httpsPort: 46443,
      fallbackReasons: { http: "occupied" },
    });
  });

  test("a foreign HTTP port holder records an HTTP-only fallback reason", async () => {
    // Given
    const f = fixture();
    f.foreign.add(46080);
    // When
    await Effect.runPromise(Effect.scoped(f.service.setup(config, { reacquirePorts: true })));
    // Then
    const state = await f.state();
    expect(state).toMatchObject({
      mode: "fallback",
      httpPort: 46081,
      httpsPort: 46443,
      fallbackReasons: { http: "occupied" },
    });
  });

  test("prepare keeps the owned fallback pair and refreshes reasons when preferred ports become free", async () => {
    // Given
    const f = fixture("win32");
    f.seed(fallback);
    if (f.service.prepare === undefined) throw new Error("prepare is unavailable");
    // When
    await Effect.runPromise(f.service.prepare(config));
    // Then
    expect(await f.state()).toMatchObject({
      mode: "fallback",
      httpPort: 46081,
      httpsPort: 46444,
      fallbackReasons: { http: "retained", https: "retained" },
    });
    expect(f.applied).toEqual([]);
  });

  test("prepare rescans changed preferences without discarding the owned HTTPS port", async () => {
    // Given
    const f = fixture();
    f.seed(direct);
    if (f.service.prepare === undefined) throw new Error("prepare is unavailable");
    // When
    await Effect.runPromise(f.service.prepare({ ...config, router: { ...router, httpPort: 46090 } }));
    // Then
    expect(await f.state()).toMatchObject({ mode: "direct", httpPort: 46090, httpsPort: 46443 });
  });

  test("app-start router setup keeps an owned fallback pair when preferences are unchanged", async () => {
    // Given
    const f = fixture("win32");
    f.seed(fallback);
    // When
    await Effect.runPromise(Effect.scoped(f.service.setup(config)));
    // Then
    const expected = {
      mode: "fallback",
      httpPort: 46081,
      httpsPort: 46444,
      fallbackReasons: { http: "retained", https: "retained" },
    };
    expect(await f.state()).toMatchObject(expected);
    expect(f.applied).toEqual([]);
  });

  for (const platform of ["linux", "win32"] as const) {
    test(`ownership query failure keeps conservative fallback classification on ${platform}`, async () => {
      // Given
      const f = fixture(platform);
      f.seed(direct);
      f.failOwnership();
      // When
      await Effect.runPromise(Effect.scoped(f.service.setup(config, { reacquirePorts: true })));
      // Then
      expect(await f.state()).toMatchObject({
        mode: "fallback",
        httpPort: 46081,
        httpsPort: 46444,
        fallbackReasons: { http: "occupied", https: "occupied" },
      });
    });
  }

  test("first setup on free ports never queries router ownership", async () => {
    // Given
    const f = fixture();
    f.failOwnership();
    // When
    await Effect.runPromise(Effect.scoped(f.service.setup(config, { reacquirePorts: true })));
    // Then
    expect(await f.state()).toMatchObject({ mode: "direct", httpPort: 46080, httpsPort: 46443 });
    expect(f.ownershipRequests).toEqual([]);
  });
});
