import { describe, expect, test } from "bun:test";

import { resolveLiveProviderSocket } from "@lando/engine/testing/live-provider-socket";
import { Effect, Schedule } from "effect";

import { postgresServiceType } from "../src/services/postgres.ts";
import { composeCatalogConfigPlan } from "./support/catalog-config-app.ts";
import {
  acquireLiveApp,
  acquireTempAppRoot,
  defaultLiveAppLifecycle,
  execUntil,
  writeFixture,
} from "./support/live-app-scope.ts";

const IMAGES = ["postgres:15", "postgres:16", "postgres:17", "postgres:18", "postgres:19"] as const;
const DERIVED = [
  "postgres:13",
  "postgres:16-alpine",
  "pgvector/pgvector:pg18",
  "postgis/postgis:17-3.5",
] as const;
const FIRST_START_MS = 240_000;

const LITERALS = [
  "a b  c",
  " leading and trailing ",
  "it's",
  'say "hi"',
  "C:\\new\\table",
  "a=b = c",
  "a#b # c",
  "$HOME ${PATH} $$",
  "`id` $(id) ; true",
  "héllo ☃",
  "-c",
  "",
];
/** The server keeps any text under a dotted name whose extension it has not loaded. */
const literalKey = (index: number) => `lando.t${index}`;

type Settings = Readonly<Record<string, string | number | boolean>>;
type ServerSettings = { readonly conf?: Settings; readonly serverFile?: string };

const socket = Effect.suspend(() => {
  const socketPath = resolveLiveProviderSocket()?.socketPath;
  return socketPath === undefined
    ? Effect.fail(new Error("a live provider socket is required"))
    : Effect.succeed(socketPath);
});

const slugFor = (image: string) =>
  `conf${image.replaceAll(/[^a-z0-9]/gu, "").slice(-12)}-${crypto.randomUUID().slice(0, 8)}`;

const planFor = Effect.fnUntraced(function* (
  target: { readonly image: string; readonly slug: string; readonly appRoot: string },
  { conf, serverFile }: ServerSettings,
) {
  if (serverFile !== undefined) yield* writeFixture(target.appRoot, "config/postgresql.conf", serverFile);
  return yield* composeCatalogConfigPlan({
    serviceType: postgresServiceType,
    slug: target.slug,
    serviceName: "db",
    appRoot: target.appRoot,
    service: {
      type: "postgres",
      image: target.image,
      ...(conf === undefined ? {} : { conf }),
      ...(serverFile === undefined ? {} : { configFiles: { server: "config/postgresql.conf" } }),
    },
    source: "postgres-conf.integration.test",
  });
});

const settingsQuery = (names: ReadonlyArray<string>): ReadonlyArray<string> => [
  "sh",
  "-c",
  'exec psql -h 127.0.0.1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -X -tA -c "$1"',
  "sh",
  `SELECT json_build_array(${names.map((name) => `current_setting('${name}')`).join(", ")})`,
];

const live = describe.skipIf(resolveLiveProviderSocket() === undefined);

live("conf settings through real PostgreSQL servers", () => {
  test.each([...IMAGES, ...DERIVED])(
    "%s reads every value literally, after configFiles.server",
    async (image) => {
      // Given
      const literals = Object.fromEntries(LITERALS.map((text, index) => [literalKey(index), text]));
      // When
      const observed = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const appRoot = yield* acquireTempAppRoot("lando-postgres-conf-");
            const plan = yield* planFor(
              { image, slug: slugFor(image), appRoot },
              {
                serverFile: "listen_addresses = '*'\nmax_connections = 41\nwork_mem = '5MB'\njit = on\n",
                conf: { ...literals, Max_Connections: 42, jit: false, random_page_cost: 1.5 },
              },
            );
            const app = yield* acquireLiveApp({ plan, socketPath: yield* socket });
            return yield* execUntil({
              app,
              service: "db",
              command: settingsQuery([
                "max_connections",
                "work_mem",
                "jit",
                "random_page_cost",
                "port",
                "data_directory",
                ...LITERALS.map((_, index) => literalKey(index)),
              ]),
              accept: (result) => result.exitCode === 0,
              timeoutMs: 150_000,
            });
          }),
        ),
      );
      // Then: conf wins where both set a setting, and the file keeps the rest.
      expect(JSON.parse(observed.stdout)).toEqual([
        "42",
        "5MB",
        "off",
        "1.5",
        "5432",
        "/var/lib/postgresql/data",
        ...LITERALS,
      ]);
    },
    FIRST_START_MS,
  );

  const UNKNOWN = 'unrecognized configuration parameter "no_such_setting"';
  const MISSING_LIBRARY = 'could not access file "no_such_library"';
  test.each([
    ...["postgres:16", "postgres:19", ...DERIVED].map((image) => ({
      image,
      refused: { conf: { no_such_setting: 5 } },
      message: UNKNOWN,
    })),
    { image: "postgres:16", refused: { serverFile: "no_such_setting = 5\n" }, message: UNKNOWN },
    ...["postgres:15", "postgres:19", "pgvector/pgvector:pg18"].map((image) => ({
      image,
      refused: { conf: { shared_preload_libraries: "no_such_library" } },
      message: MISSING_LIBRARY,
    })),
  ] satisfies ReadonlyArray<{ image: string; refused: ServerSettings; message: string }>)(
    "$image starts once the setting its first start refused is corrected: $refused",
    async ({ image, refused, message }) => {
      const recovered = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const appRoot = yield* acquireTempAppRoot("lando-postgres-conf-");
            const target = { image, slug: slugFor(image), appRoot };
            // Given: a new database whose first start names the setting it refuses.
            const app = yield* acquireLiveApp({
              plan: yield* planFor(target, refused),
              socketPath: yield* socket,
            });
            yield* Effect.suspend(() => app.diagnose?.("db") ?? Effect.succeed("")).pipe(
              Effect.repeat({
                schedule: Schedule.spaced("250 millis"),
                until: (report) => report.startsWith("state=exited") && report.includes(message),
              }),
              Effect.timeout("60 seconds"),
            );
            // When: only the setting changes; the data volume stays.
            const next = yield* planFor(target, { conf: { max_connections: 42 } });
            yield* defaultLiveAppLifecycle.bringDown(app.plan, app.api, {});
            yield* defaultLiveAppLifecycle.bringUp(next, app.api);
            return yield* execUntil({
              app,
              service: "db",
              command: settingsQuery(["max_connections"]),
              accept: (result) => result.exitCode === 0,
              timeoutMs: 150_000,
            });
          }),
        ),
      );
      // Then
      expect(JSON.parse(recovered.stdout)).toEqual(["42"]);
    },
    FIRST_START_MS,
  );
});
