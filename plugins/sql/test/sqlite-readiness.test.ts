import { afterEach, expect, test } from "bun:test";
import { Effect } from "effect";
import { withSuspendedSqlite } from "../src/sqlite-suspension.ts";
import { cleanupSqlTestDeps, makeSqlTestDeps } from "./support/fakes.ts";

afterEach(cleanupSqlTestDeps);
test("SQLite data stays as it is when the service may not be waited for afterwards", async () => {
  const f = makeSqlTestDeps({ password: "secret" });
  const ran: string[] = [];
  const failure = await Effect.runPromise(
    withSuspendedSqlite(
      {
        ...f.deps,
        waitForReady: (...services) => (services.length === 0 ? Effect.fail("not approved") : Effect.void),
        suspend: () => Effect.sync(() => void ran.push("suspend")),
      },
      { kind: "file", family: "sqlite", name: "database", type: "php", path: "db.sqlite" },
      () => Effect.sync(() => void ran.push("mutation")),
    ).pipe(Effect.flip),
  );
  expect({ failure, ran }).toEqual({ failure: "not approved", ran: [] });
});

test.each([false, true])(
  "SQLite resume readiness failure preserves a prior mutation failure (%s)",
  async (mutationFails) => {
    const f = makeSqlTestDeps({ password: "secret" });
    const failure = await Effect.runPromise(
      withSuspendedSqlite(
        {
          ...f.deps,
          waitForReady: (...services: readonly string[]) =>
            services.length === 0 ? Effect.void : Effect.fail("effective readiness failed"),
        },
        { kind: "file", family: "sqlite", name: "database", type: "php", path: "db.sqlite" },
        () => (mutationFails ? Effect.fail("mutation failed") : Effect.succeed("completed")),
      ).pipe(Effect.flip),
    );
    expect(failure).toBe(mutationFails ? "mutation failed" : "effective readiness failed");
    expect(f.published()).toEqual(mutationFails ? ["message.warn"] : []);
    const warnings = f.events().filter((event) => event._tag === "message.warn");
    if (mutationFails) {
      expect(warnings[0]?.body).toBe(
        "Lando could not confirm that service database resumed and became ready after the failed SQLite operation.",
      );
    }
    expect(warnings).toMatchObject(
      mutationFails
        ? [
            {
              code: "LANDO_SERVICE_NOT_RESUMED",
              remediation: "Run `lando start` to bring it back.",
              context: { service: "database" },
            },
          ]
        : [],
    );
  },
);
