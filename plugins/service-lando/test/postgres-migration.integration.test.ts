import { describe, expect, test } from "bun:test";
import { makeProviderDataPlane } from "@lando/container-runtime/data-plane";
import { standaloneSecretsRedactor } from "@lando/container-runtime/redact";
import { resolveLiveProviderSocket } from "@lando/engine/testing/live-provider-socket";
import { makePodmanApiClient } from "@lando/provider-lando";
import { DATA_MIGRATION_NOTE_MARKER, DATA_MIGRATION_REASON_MARKER } from "@lando/sdk/schema";
import { Effect, Stream } from "effect";

import { postgresMigration } from "../src/services/_postgres-migration.ts";

const DATA = "/var/lib/postgresql/data";
const image = (tag: string) => `docker.io/library/postgres:${tag}`;
const { dump, load, reasons, notes } = postgresMigration([]);
const live = resolveLiveProviderSocket();

type Side = { readonly out: Uint8Array; readonly err: string; readonly exit: number };

/** Runs one container from standard input to standard output, the way the engine runs a migration. */
const run = (tag: string, command: readonly string[], stdin?: Uint8Array): Promise<Side> => {
  if (live === undefined) throw new Error("live PostgreSQL migration test requires a provider socket");
  const plane = makeProviderDataPlane({
    providerId: "lando",
    api: makePodmanApiClient(live.socketPath),
    capabilities: { volumeSnapshot: "none" },
    redactor: standaloneSecretsRedactor({}),
  });
  const [entrypoint = "", ...args] = command;
  const out: Uint8Array[] = [];
  const err: Uint8Array[] = [];
  let exit = -1;
  return Effect.runPromise(
    plane
      .runStream({
        image: image(tag),
        entrypoint: [entrypoint],
        command: args,
        user: "0:0",
        env: { LANDO_DATA_DIR: DATA, PGDATA: DATA },
        captureStdout: true,
        remove: true,
        ...(stdin === undefined ? {} : { stdinStream: Stream.toAsyncIterable(Stream.make(stdin)) }),
      })
      .pipe(
        Stream.runForEach((chunk) =>
          Effect.sync(() => {
            if (!("kind" in chunk)) exit = chunk.exitCode;
            else (chunk.kind === "stderr" ? err : out).push(chunk.chunk);
          }),
        ),
        Effect.scoped,
      ),
  ).then(() => ({ out: Buffer.concat(out), err: Buffer.concat(err).toString(), exit }));
};

const reason = ({ err }: Side) =>
  err
    .split("\n")
    .find((line) => line.startsWith(`${DATA_MIGRATION_REASON_MARKER} `))
    ?.split(" ")
    .slice(1);

/** A data directory as a tar, made by the image's own first start and then changed by SQL and a script. */
const seed = async (
  tag: string,
  sql: string,
  options: { readonly env?: string; readonly after?: string } = {},
) => {
  const { out, err, exit } = await run(tag, [
    "bash",
    "-c",
    `set -e
exec 3>&1 1>&2
export POSTGRES_USER=lando POSTGRES_PASSWORD=lando POSTGRES_DB=app ${options.env ?? ""}
cat >/docker-entrypoint-initdb.d/seed.sql <<'SEED'
${sql}
SEED
docker-entrypoint.sh postgres &
for attempt in $(seq 240); do pg_isready -q -h 127.0.0.1 -U lando && break; sleep 0.25; done
pg_isready -h 127.0.0.1 -U lando
kill -INT $!; wait $! || true
cd "$PGDATA"
${options.after ?? ""}
tar -cf - . >&3`,
  ]);
  if (exit !== 0) throw new Error(`could not prepare PostgreSQL ${tag} data: ${err.slice(-2000)}`);
  return out;
};

const UNPACK = 'mkdir -p "$PGDATA" && tar -xf - -C "$PGDATA"';

const dumpOf = (tag: string, data: Uint8Array, change = "", { command } = dump) =>
  run(
    tag,
    ["bash", "-c", `${UNPACK} && cd "$PGDATA" && { ${change || ":"}; } && exec "$@"`, "seed", ...command],
    data,
  );

/** The data directory the load leaves behind, as a tar. */
const loadOf = (tag: string, stream: Uint8Array, change = "", { command } = load) =>
  run(
    tag,
    [
      "bash",
      "-c",
      `set -e; exec 3>&1 1>&2; ${change || ":"}; "$@"; tar -C "$LANDO_DATA_DIR" -cf - . >&3`,
      "load",
      ...command,
    ],
    stream,
  );

/** What the ordinary image answers over TCP, as the service's own user, on a loaded directory. */
const query = async (tag: string, data: Uint8Array, statements: Readonly<Record<string, string>>) => {
  const { out, err, exit } = await run(
    tag,
    [
      "bash",
      "-c",
      `set -e
exec 3>&1 1>&2
${UNPACK}
docker-entrypoint.sh postgres &
for attempt in $(seq 240); do pg_isready -q -h 127.0.0.1 -U lando && break; sleep 0.25; done
export PGPASSWORD=lando
${Object.values(statements)
  .map(
    (text) =>
      `psql -XAt -v ON_ERROR_STOP=1 -h "$(hostname)" -U lando -d app -c ${Bun.$.escape(text)} >&3; printf '\\0' >&3`,
  )
  .join("\n")}
kill -INT $!; wait $! || true`,
    ],
    data,
  );
  if (exit !== 0) throw new Error(`PostgreSQL ${tag} did not serve the data: ${err.slice(-2000)}`);
  const answers = new TextDecoder().decode(out).split("\0");
  return Object.fromEntries(Object.keys(statements).map((name, index) => [name, answers[index]?.trim()]));
};

const RICH = String.raw`
CREATE ROLE "we""ird; role" LOGIN PASSWORD 'pw$1';
CREATE ROLE reader;
GRANT reader TO "we""ird; role" WITH ADMIN OPTION;
CREATE TABLE notes (id serial PRIMARY KEY, body text);
INSERT INTO notes (body) SELECT 'row ' || g || E'\n\\ \t ü "q"' FROM generate_series(1, 5000) g;
INSERT INTO notes (body) VALUES ('\restrict abc'), ('\.'), ('CREATE ROLE "lando";');
CREATE INDEX ON notes (body);
ALTER TABLE notes OWNER TO "we""ird; role";
CREATE EXTENSION hstore;
SELECT lo_from_bytea(0, 'large object');
CREATE DATABASE "odd ' db=\x" OWNER "we""ird; role" ENCODING 'UTF8' LC_COLLATE 'C' LC_CTYPE 'C' TEMPLATE template0;
CREATE DATABASE frozen;
ALTER DATABASE frozen SET default_transaction_read_only = on;
ALTER DATABASE app SET work_mem = '8MB';
ALTER ROLE reader IN DATABASE postgres SET work_mem = '7MB';
ALTER ROLE ALL SET lock_timeout = '77s';
REVOKE CONNECT ON DATABASE postgres FROM PUBLIC;
ALTER SYSTEM SET log_line_prefix = 'it''s \ %m ';
ALTER SYSTEM SET old_snapshot_threshold = '10min';`;

const RICH_CHECKS = {
  rows: "SELECT count(*), sum(length(body)) FROM notes",
  literals: "SELECT string_agg(body, '|' ORDER BY id) FROM notes WHERE id > 5000",
  next: "SELECT nextval('notes_id_seq')",
  owner: "SELECT tableowner FROM pg_tables WHERE tablename = 'notes'",
  admin: "SELECT admin_option FROM pg_auth_members WHERE roleid = 'reader'::regrole",
  extension: "SELECT hstore('a', '1') -> 'a'",
  object: "SELECT convert_from(lo_get(oid), 'UTF8') FROM pg_largeobject_metadata",
  databases:
    "SELECT string_agg(datname || ' ' || pg_get_userbyid(datdba) || ' ' || datcollate, ',' ORDER BY datname) FROM pg_database WHERE datname NOT LIKE 'template%'",
  settings:
    "SELECT string_agg(concat_ws(' ', d.datname, r.rolname, setconfig), ',' ORDER BY setconfig) FROM pg_db_role_setting s LEFT JOIN pg_database d ON d.oid = setdatabase LEFT JOIN pg_roles r ON r.oid = setrole",
  connect: "SELECT has_database_privilege('reader', 'postgres', 'CONNECT')",
  prefix: "SHOW log_line_prefix",
};

describe("PostgreSQL migration", () => {
  test.skipIf(live === undefined).each([
    ["16", "17-alpine"],
    // Servers from before subscriptions, pg_wal and the built-in monitoring roles, and before starts_with().
    ["9.6", "18"],
    ["10", "18"],
  ])(
    "%s to %s gets everything the old server held",
    async (from, to) => {
      const source = await seed(from, RICH, {
        after: `echo "host all all 10.9.9.9/32 md5" >>pg_hba.conf; printf kept >custom.txt`,
      });
      const dumped = await dumpOf(from, source);
      expect({ exit: dumped.exit, err: dumped.err }).toEqual({ exit: 0, err: "" });
      const loaded = await loadOf(to, dumped.out);

      expect(loaded.exit).toBe(0);
      // PostgreSQL 17 removed the setting.
      expect(loaded.err).toContain(`${DATA_MIGRATION_NOTE_MARKER} setting old_snapshot_threshold\n`);
      expect(notes).toHaveProperty("setting");
      const [before, after] = [
        await query(from, source, RICH_CHECKS),
        await query(to, loaded.out, {
          ...RICH_CHECKS,
          files:
            "SELECT pg_read_file('custom.txt') || ' ' || (SELECT count(*) FROM pg_hba_file_rules WHERE address = '10.9.9.9')",
          analyzed: "SELECT reltuples FROM pg_class WHERE relname = 'notes'",
        }),
      ];
      expect(before.rows).toStartWith("5003|");
      expect(after).toEqual({ ...before, files: "kept 1", analyzed: "5003" });
    },
    240_000,
  );

  test.skipIf(live === undefined)(
    "a crashed server's data keeps its locale provider, checksums, owner, and grants on the public schema",
    async () => {
      const source = await seed("13", "CREATE ROLE reader; CREATE TABLE t AS SELECT 1 AS x;", {
        env: "POSTGRES_INITDB_ARGS=--data-checksums",
      });
      const crash = `gosu postgres pg_ctl -D "$PGDATA" -w start >/dev/null && gosu postgres pg_ctl -D "$PGDATA" -m immediate stop >/dev/null && chown -R 4321:4321 "$PGDATA"`;
      const dumped = await dumpOf("13", source, crash);
      expect({ exit: dumped.exit, err: dumped.err }).toEqual({ exit: 0, err: "" });
      const loaded = await loadOf("18", dumped.out);
      expect(loaded.exit).toBe(0);

      const listing = await run("18", ["bash", "-c", "tar -tvf - --numeric-owner"], loaded.out);
      // Lando gives the volume the owner and mode of this directory.
      const files = new TextDecoder().decode(listing.out).trim().split("\n");
      expect(files.find((line) => line.endsWith(" ./"))).toMatch(/^drwx------ 4321\/4321 /u);
      expect(files.filter((line) => !line.includes(" 4321/4321 "))).toEqual([]);
      expect(
        await query("18", loaded.out, {
          checksums: "SHOW data_checksums",
          create: "SELECT has_schema_privilege('reader', 'public', 'CREATE')",
          rows: "SELECT x FROM t",
        }),
      ).toEqual({ checksums: "on", create: "t", rows: "1" });
    },
    240_000,
  );

  test.skipIf(live === undefined)(
    "role expiry dates, list settings, and settings that the data itself needs come across",
    async () => {
      const source = await seed(
        "13",
        `CREATE ROLE temp LOGIN VALID UNTIL '2030-01-01 12:34:56.5+03';
ALTER DATABASE postgres SET search_path = '';
ALTER ROLE ALL SET search_path = '$user', 'odd "name, x', public;
CREATE FUNCTION allowed() RETURNS boolean LANGUAGE sql AS $$ SELECT current_setting('app.mode') = 'on' $$;
SET app.mode = 'on';
CREATE TABLE guarded (x int CHECK (allowed()));
INSERT INTO guarded VALUES (1);`,
        { after: `echo "app.mode = 'on'" >>postgresql.conf` },
      );
      const dumped = await dumpOf("13", source);
      expect({ exit: dumped.exit, err: dumped.err }).toEqual({ exit: 0, err: "" });
      const loaded = await loadOf("17", dumped.out);
      expect({ exit: loaded.exit, err: loaded.err }).toEqual({ exit: 0, err: "" });

      const checks = {
        expiry: "SELECT rolvaliduntil AT TIME ZONE 'UTC' FROM pg_roles WHERE rolname = 'temp'",
        lists:
          "SELECT string_agg(concat_ws(' ', datname, setconfig), ',' ORDER BY datname) FROM pg_db_role_setting LEFT JOIN pg_database d ON d.oid = setdatabase",
        rows: "SELECT x FROM public.guarded",
      };
      const before = await query("13", source, checks);
      expect(before).toMatchObject({ expiry: "2030-01-01 09:34:56.5", rows: "1" });
      expect(await query("17", loaded.out, checks)).toEqual(before);
    },
    240_000,
  );

  test.skipIf(live === undefined)(
    "a TimescaleDB database loads with its rules off and gets its own repair afterwards",
    async () => {
      // The real images are 2 GB each. This has the two parts of its documented restore that the move uses.
      const install = `cd "$(pg_config --sharedir)/extension" && echo "default_version = '1'" >timescaledb.control && cat >timescaledb--1.sql <<'EXTENSION'
CREATE TABLE repairs (at timestamptz);
CREATE FUNCTION timescaledb_post_restore() RETURNS boolean LANGUAGE sql AS 'INSERT INTO @extschema@.repairs VALUES (now()) RETURNING true';
EXTENSION
cd "$PGDATA"`;
      const change = `${install}
gosu postgres pg_ctl -D "$PGDATA" -w start >/dev/null
gosu postgres psql -q -v ON_ERROR_STOP=1 -U lando -d app <<'SQL'
CREATE SCHEMA "odd ext";
CREATE EXTENSION timescaledb SCHEMA "odd ext";
SET timescaledb.restoring = 'on';
CREATE TABLE chunk (x int CHECK (current_setting('timescaledb.restoring') = 'on'));
INSERT INTO chunk VALUES (1);
SQL
gosu postgres pg_ctl -D "$PGDATA" -w stop >/dev/null`;
      const dumped = await dumpOf("16", await seed("16", ""), change);
      expect({ exit: dumped.exit, err: dumped.err }).toEqual({ exit: 0, err: "" });
      const loaded = await loadOf("17", dumped.out, `mkdir -p "$PGDATA"; ${install}; cd /`);
      expect({ exit: loaded.exit, err: loaded.err }).toEqual({ exit: 0, err: "" });
      expect(
        await query("17", loaded.out, {
          rows: "SELECT x FROM chunk",
          repairs: 'SELECT count(*) FROM "odd ext".repairs',
        }),
      ).toEqual({ rows: "1", repairs: "1" });
    },
    240_000,
  );

  test.skipIf(live === undefined)(
    "the service's own settings apply to both servers, and one only the new version has does not stop the old",
    async () => {
      const source = await seed(
        "14",
        "CREATE ROLE boss; ALTER SCHEMA public OWNER TO boss; ALTER DATABASE postgres IS_TEMPLATE true; CREATE EXTENSION pg_stat_statements;",
      );
      const settings = [
        "wal_level=logical",
        "shared_preload_libraries=pg_stat_statements",
        "transaction_timeout=5min",
      ];
      const start = `gosu postgres pg_ctl -D "$PGDATA" -w -o "-c wal_level=logical" start >/dev/null`;
      const query14 = "gosu postgres psql -q -U lando -d app -c";
      const own = postgresMigration(settings);
      const dumped = await dumpOf(
        "14",
        source,
        `${start} && ${query14} "SELECT pg_create_logical_replication_slot('cdc', 'pgoutput')" >/dev/null && ${query14} "CREATE SUBSCRIPTION far CONNECTION 'host=nowhere' PUBLICATION p WITH (connect = false)" 2>/dev/null && gosu postgres pg_ctl -D "$PGDATA" -w stop >/dev/null`,
        own.dump,
      );
      expect(dumped.exit).toBe(0);
      expect(dumped.err).toContain(`${DATA_MIGRATION_NOTE_MARKER} slots cdc`);
      expect(dumped.err).toContain(`${DATA_MIGRATION_NOTE_MARKER} subscriptions far`);
      expect(notes).toMatchObject({ slots: expect.any(String), subscriptions: expect.any(String) });
      const loaded = await loadOf("17", dumped.out, "", own.load);
      expect({ exit: loaded.exit, err: loaded.err }).toEqual({ exit: 0, err: "" });
      expect(
        await query("17", loaded.out, {
          owner: "SELECT nspowner::regrole FROM pg_namespace WHERE nspname = 'public'",
          template: "SELECT datistemplate FROM pg_database WHERE datname = 'postgres'",
          subscription: "SELECT subname, subenabled FROM pg_subscription",
        }),
      ).toEqual({ owner: "boss", template: "t", subscription: "far|f" });

      const refused = await loadOf(
        "17",
        dumped.out,
        "",
        postgresMigration(["shared_preload_libraries=nolib"]).load,
      );
      expect(refused.exit).not.toBe(0);
      expect(reason(refused)?.slice(0, 5)).toEqual(["new-server", "could", "not", "access", "file"]);
    },
    240_000,
  );

  test.skipIf(live === undefined)(
    "a side that cannot finish says why",
    async () => {
      const source = await seed(
        "16",
        "CREATE EXTENSION adminpack; CREATE TABLE secrets AS SELECT 'hunter2'::text AS value;",
      );
      const standby = await dumpOf("16", source, "touch standby.signal");
      expect(standby.exit).not.toBe(0);
      expect(reason(standby)).toEqual(["standby"]);
      const { out: stream } = await dumpOf("16", source);

      const missing = await loadOf("17", stream);
      expect(missing.exit).not.toBe(0);
      expect(reason(missing)).toEqual(["extension-missing", "adminpack"]);

      const cut = await loadOf("17", stream.subarray(0, 2000));
      expect(cut.exit).not.toBe(0);
      expect(reason(cut)?.[0]).toBe("stream-incomplete");

      const closed = await dumpOf(
        "16",
        source,
        `gosu postgres pg_ctl -D "$PGDATA" -w start >/dev/null && gosu postgres psql -q -U lando -d app -c 'CREATE DATABASE shut' && gosu postgres psql -q -U lando -d app -c 'ALTER DATABASE shut ALLOW_CONNECTIONS false' && gosu postgres pg_ctl -D "$PGDATA" -w stop >/dev/null`,
      );
      expect(closed.exit).not.toBe(0);
      expect(reason(closed)).toEqual(["closed-database", "shut"]);

      for (const side of [standby, missing, cut, closed]) {
        expect(reasons[reason(side)?.[0] ?? ""]).toBeDefined();
        expect(side.err).not.toContain("hunter2");
      }
    },
    240_000,
  );
});
