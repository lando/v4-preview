import { describe, expect, test } from "bun:test";
import type { LandoEvent } from "@lando/sdk/services";
import { Clock, Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";

import { assertAdvertisedForward } from "../src/proxy-setup.ts";

describe("assertAdvertisedForward", () => {
  test("waits for both advertised ports when HTTPS binds after HTTP", async () => {
    // Given
    const calls: string[] = [];
    const warnings: string[] = [];
    const check = assertAdvertisedForward(
      {
        probeForward: (_host, _port, role) =>
          Effect.sync(() => {
            calls.push(role);
            return {
              kind:
                role === "http" || calls.filter((call) => call === "https").length > 3
                  ? ("success" as const)
                  : ("failure" as const),
            };
          }),
        events: {
          publish: (event) =>
            Effect.sync(() => {
              if (event._tag === "message.warn" && typeof event.body === "string") warnings.push(event.body);
            }),
        },
      },
      { http: 8080, https: 8443 },
    );
    // When
    const elapsed = await Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(check);
        yield* TestClock.adjust(750);
        yield* Fiber.join(fiber);
        return yield* Clock.currentTimeMillis;
      }).pipe(Effect.provide(TestClock.layer())),
    );
    // Then
    expect(calls).toEqual(["http", "https", "http", "https", "http", "https", "http", "https"]);
    expect(elapsed).toBe(750);
    expect(warnings).toEqual([]);
  });

  for (const context of ["setup", "revalidation"] as const) {
    test(`warns only at the deadline with ${context} remediation when a port never binds`, async () => {
      // Given
      const warnings: LandoEvent[] = [];
      const check = assertAdvertisedForward(
        {
          probeForward: (_host, _port, role) =>
            Effect.succeed({ kind: role === "http" ? ("success" as const) : ("failure" as const) }),
          events: {
            publish: (event) =>
              Effect.sync(() => {
                if (event._tag === "message.warn") warnings.push(event);
              }),
          },
        },
        { http: 8080, https: 8443 },
        context,
      );
      // When
      await Effect.runPromise(
        Effect.gen(function* () {
          const fiber = yield* Effect.forkChild(check);
          yield* TestClock.adjust(9999);
          expect(warnings).toEqual([]);
          yield* TestClock.adjust(1);
          yield* Fiber.join(fiber);
        }).pipe(Effect.provide(TestClock.layer())),
      );
      // Then: one coded warning whose remediation, not body, names the fix
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toMatchObject({
        _tag: "message.warn",
        code: "LANDO_ROUTER_PORTS_UNANSWERED",
        context: { httpPort: "8080", httpsPort: "8443", check: context },
      });
      expect(warnings[0]?.body).toBe("At least one advertised proxy port did not answer HTTP (8080/8443).");
      const warning = warnings[0];
      const body = warning?.body;
      const remediation = warning?.remediation;
      if (typeof remediation !== "string" || typeof body !== "string")
        throw new Error("Expected the warning to carry a body and remediation");
      expect(body).not.toContain("`lando");
      if (context === "setup") {
        expect(remediation).toContain("`lando doctor`");
        expect(remediation).toContain("`lando global:restart`");
      } else {
        expect(remediation).toContain("`lando global:logs --service=traefik --tail=100`");
        expect(remediation).toContain("`lando global:info`");
        expect(remediation).not.toContain("`lando global:restart`");
      }
    });
  }

  test("probes the HTTPS authority with TLS even when the port is not 443", async () => {
    // Given: fallback advertised 8080/8443.
    const calls: Array<{ readonly port: number; readonly role: string }> = [];

    // When: setup checks advertised forward.
    await Effect.runPromise(
      assertAdvertisedForward(
        {
          probeForward: (_host, port, role) =>
            Effect.sync(() => {
              calls.push({ port, role });
              return { kind: "success" as const };
            }),
        },
        { http: 8080, https: 8443 },
      ),
    );

    // Then: 8443 is probed as https, not plain http.
    expect(calls).toEqual([
      { port: 8080, role: "http" },
      { port: 8443, role: "https" },
    ]);
  });
});
