import { describe, expect, test } from "bun:test";
import type { Redactor } from "@lando/sdk/secrets";
import { Effect } from "effect";
import {
  ephemeralDataHelperLabels,
  listVolumeHolders,
  volumeInUseMessage,
  volumeInUseRemediation,
} from "../src/ephemeral-data-helpers.ts";

const redactor = {
  redactString: (value: string) => value.replaceAll("SENSITIVE", "[REDACTED]"),
  redactPrefix: (value: string) => ({ text: value.replaceAll("SENSITIVE", "[REDACTED]"), open: undefined }),
  redactValue: (value: unknown) => value,
} satisfies Redactor;

const holder = {
  Id: "exact-id",
  Names: ["/lando-test-data-SENSITIVE"],
  Mounts: [{ Type: "volume", Name: "data" }],
};

describe("data helper diagnostics", () => {
  test("marks only data helpers of the queried provider as helpers", async () => {
    const labels = [
      { "dev.lando.role": "relay", "dev.lando.provider": "test" },
      ephemeralDataHelperLabels({ providerId: "other" }),
      ephemeralDataHelperLabels({ providerId: "test" }),
    ];
    const body = JSON.stringify(labels.map((Labels, i) => ({ ...holder, Id: String(i), Labels })));
    const rows = await Effect.runPromise(
      listVolumeHolders(() => Effect.succeed({ status: 200, body }), "data", "test"),
    );
    expect(rows.map(({ helper }) => helper === true)).toEqual([false, false, true]);
  });
  test.each([
    { State: "created", idle: true },
    { State: "exited", idle: true },
    { State: "dead", idle: true },
    { State: "running", idle: undefined },
    { State: "paused", idle: undefined },
    { State: "restarting", idle: undefined },
    { State: "removing", idle: undefined },
    { State: "stopped", idle: undefined },
    { State: 7, idle: undefined },
    { State: undefined, idle: undefined },
  ])("a holder listed as $State reports idle=$idle and stays listed", async ({ State, idle }) => {
    const body = JSON.stringify([{ ...holder, State }]);
    const [row] = await Effect.runPromise(
      listVolumeHolders(() => Effect.succeed({ status: 200, body }), "data", "test"),
    );
    expect(row?.id).toBe("exact-id");
    expect(row?.idle).toBe(idle);
  });
  test("labels helpers without treating the labels as a reclamation lease", () => {
    expect(
      ephemeralDataHelperLabels({ providerId: "test", app: "app", appRoot: "/app", store: "data" }),
    ).toEqual({
      "dev.lando.role": "data-helper",
      "dev.lando.provider": "test",
      "dev.lando.app": "app",
      "dev.lando.app-root": "/app",
      "dev.lando.store": "data",
    });
    expect(ephemeralDataHelperLabels({ providerId: "test" })).toEqual({
      "dev.lando.role": "data-helper",
      "dev.lando.provider": "test",
    });
  });

  test("filters diagnostic holders by exact volume mount even if the daemon ignores filters", async () => {
    const calls: string[] = [];
    const holders = await Effect.runPromise(
      listVolumeHolders(
        (input) => {
          calls.push(`${input.method} ${input.path}`);
          return Effect.succeed({
            status: 200,
            body: JSON.stringify([
              holder,
              { ...holder, Id: "prefix", Mounts: [{ Type: "volume", Name: "data-extra" }] },
              { ...holder, Id: "bind", Mounts: [{ Type: "bind", Name: "data" }] },
              { ...holder, Id: "", Names: [] },
            ]),
          });
        },
        "data",
        "test",
      ),
    );
    expect(holders).toEqual([{ id: "exact-id", name: "lando-test-data-SENSITIVE" }]);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toStartWith("GET /containers/json?all=true&filters=");
    expect(
      JSON.parse(new URL(`http://test${calls[0]?.slice(4)}`).searchParams.get("filters") ?? "{}"),
    ).toEqual({ volume: ["data"] });
  });

  test.each([
    { status: 500, body: "SENSITIVE" },
    { status: 200, body: "malformed" },
    { status: 200, body: JSON.stringify([{ Id: "uncertain" }]) },
  ])("retains the original volume failure when listing is unavailable: %j", async (response) => {
    expect(
      await Effect.runPromise(listVolumeHolders(() => Effect.succeed(response), "data", "test")),
    ).toEqual([]);
  });

  test("does not expose listing failures", async () => {
    expect(
      await Effect.runPromise(listVolumeHolders(() => Effect.fail("SENSITIVE"), "data", "test")),
    ).toEqual([]);
  });

  test("bounds stalled discovery and closes the request", async () => {
    let closed = false;
    const started = performance.now();
    const holders = await Effect.runPromise(
      listVolumeHolders(
        () =>
          Effect.never.pipe(
            Effect.ensuring(
              Effect.sync(() => {
                closed = true;
              }),
            ),
          ),
        "data",
        "test",
      ),
    );
    expect(holders).toEqual([]);
    expect(closed).toBe(true);
    expect(performance.now() - started).toBeLessThan(2500);
  });

  test.each([JSON.stringify({ message: "SENSITIVE is in use" }), "SENSITIVE is in use"])(
    "redacts names, exact ids and API reasons: %s",
    (body) => {
      const message = volumeInUseMessage(
        "Removal failed.",
        [{ id: "id-SENSITIVE", name: "SENSITIVE" }],
        { body },
        redactor,
      );
      expect(message).toContain("Held by [REDACTED] (id-[REDACTED])");
      expect(message).not.toContain("SENSITIVE");
      const remediation = volumeInUseRemediation({
        ...redactor,
        redactString: (value) => value.replaceAll("lando doctor", "[REDACTED]"),
        redactPrefix: (value) => ({ text: value.replaceAll("lando doctor", "[REDACTED]"), open: undefined }),
      });
      expect(remediation).toContain("[REDACTED]");
      expect(remediation).not.toContain("lando doctor");
    },
  );
});
