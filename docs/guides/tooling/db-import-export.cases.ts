import { expect } from "bun:test";
import { mkdir, readdir, realpath, symlink } from "node:fs/promises";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { Effect, Schema } from "effect";
import type { GuideCase } from "../../../scripts/guides/guide-case.ts";
import { interruptedGcRetention } from "./db-retention-case-support.ts";

const decode = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.JsonObject));

const decodeSnapshots = Schema.decodeUnknownSync(
  Schema.Struct({ snapshots: Schema.Array(Schema.Struct({ id: Schema.String })) }),
);

/** The command envelope, which streaming commands wrap in a final `result` frame. */
const terminal = (stdout: string) => {
  const last = decode(stdout.trimEnd().split("\n").at(-1) ?? "");
  return last._tag === "result" ? Schema.decodeUnknownSync(Schema.JsonObject)(last.envelope) : last;
};

export const cases: readonly GuideCase[] = [
  {
    id: "interrupted-gc-retention",
    reason: "A held standalone snapshot stays listed but does not displace an ordinary retention slot.",
    tags: ["sql", "lifecycle"],
    layer: "scenario",
    run: (context) => interruptedGcRetention(context),
  },
  {
    id: "mcp-invocation-path",
    reason: "Verify SQL import and export resolve paths from the MCP call's appPath.",
    tags: ["mcp", "sql", "@smoke"],
    layer: "e2e",
    timeout: 240_000,
    run: (context) =>
      Effect.gen(function* () {
        yield* context.fixtures.use("two-db");
        const app = yield* context.fixtures.use("one-db");
        const landofile = join(app, ".lando.yml");
        yield* Effect.promise(async () => {
          const authored = await Bun.file(landofile).text();
          await Bun.write(
            landofile,
            authored.replace("name: one-db", `name: sql-mcp-${crypto.randomUUID()}`),
          );
        });
        const nested = join(app, "..backups");
        const alias = join(context.testDir, "alias");
        yield* Effect.promise(() => mkdir(nested));
        yield* Effect.promise(() => symlink(app, alias, "junction"));
        yield* Effect.addFinalizer(() =>
          context.runCli("lando destroy --volumes --yes --format=json").pipe(
            Effect.tap((run) => Effect.sync(() => expect(run.exitCode, run.stderr).toBe(0))),
            Effect.orDie,
          ),
        );
        const started = yield* context.runCli("lando start --format=json");
        expect(started.exitCode, started.stderr).toBe(0);
        const child = yield* context.startCli("lando mcp --allow db:import --allow db:export", {
          stdin: "pipe",
        });
        const receive = (id: number) =>
          child.stdoutLine((line) => decode(line).id === id).pipe(Effect.map(decode));
        const send = (message: object) => child.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
        yield* send({
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-06-18",
            capabilities: {},
            clientInfo: { name: "guide", version: "1" },
          },
        });
        expect(yield* receive(1)).toMatchObject({ result: { serverInfo: { name: "lando" } } });
        yield* send({ method: "notifications/initialized" });
        const call = (id: number, name: string, input: object) =>
          send({
            id,
            method: "tools/call",
            params: { name, arguments: { appPath: "../alias/..backups", ...input } },
          }).pipe(Effect.andThen(receive(id)));
        const listed = yield* call(2, "db:snapshots", { flags: { "from-path": "../../two-db" } });
        expect(listed).toMatchObject({ result: { isError: false, structuredContent: { ok: true } } });
        const cwd = yield* Effect.promise(() => realpath(nested));
        const imported = yield* call(3, "db:import", {
          args: { file: "missing.sql" },
          flags: { yes: true },
        });
        expect(imported).toMatchObject({
          result: {
            isError: true,
            structuredContent: {
              ok: false,
              error: { _tag: "SqlDumpNotFoundError", path: join(cwd, "missing.sql") },
            },
          },
        });
        const exported = yield* call(4, "db:export", { flags: { yes: true } });
        expect(exported).toMatchObject({
          result: {
            isError: false,
            structuredContent: { ok: true, result: { file: join(cwd, "database.sql.gz") } },
          },
        });
        expect(yield* Effect.promise(() => Bun.file(join(nested, "database.sql.gz")).exists())).toBe(true);
        expect(yield* Effect.promise(() => Bun.file(join(app, "database.sql.gz")).exists())).toBe(false);
        const missing = yield* call(5, "db:export", {
          appPath: "../alias/missing-directory",
          flags: { yes: true },
          args: { file: "no-fallback.sql" },
        });
        expect(missing).toMatchObject({
          result: { isError: true, structuredContent: { ok: false, error: { _tag: "FileIoError" } } },
        });
        expect(yield* Effect.promise(() => Bun.file(join(app, "no-fallback.sql")).exists())).toBe(false);
        yield* child.closeInput;
        expect(yield* child.result).toMatchObject({ exitCode: 0 });
      }),
  },
  {
    id: "sql-without-set-names-is-utf8",
    reason:
      "SQL that names no character set is stored as UTF-8 by db:import and by the client commands, and latin1 text loads once it says so (#3973).",
    tags: ["sql", "charset"],
    layer: "e2e",
    timeout: 600_000,
    run: (context) =>
      Effect.gen(function* () {
        const app = yield* context.fixtures.use("sandbox-dumps");
        const text = "Café ☕ 日本 🎉";
        const utf8 = `DROP TABLE IF EXISTS words;
CREATE TABLE words (word varchar(50) CHARACTER SET utf8mb4);
INSERT INTO words VALUES ('${text}');
`;
        const latin1 = "UPDATE words SET word = 'Café';\n";
        yield* Effect.promise(async () => {
          const landofile = join(app, ".lando.yml");
          const authored = await Bun.file(landofile).text();
          await Bun.write(
            landofile,
            authored.replace("mariadb-sandbox-dumps", `charset-${crypto.randomUUID()}`),
          );
          await Bun.write(join(app, "utf8.sql"), utf8);
          await Bun.write(join(app, "latin1.sql"), Buffer.from(latin1, "latin1"));
          await Bun.write(
            join(app, "named-latin1.sql"),
            Buffer.from(`SET NAMES latin1;\n${latin1}`, "latin1"),
          );
        });
        yield* Effect.addFinalizer(() =>
          context.runCli("lando destroy --volumes --yes --format=json").pipe(
            Effect.tap((run) => Effect.sync(() => expect(run.exitCode, run.stderr).toBe(0))),
            Effect.orDie,
          ),
        );
        const run = (argv: ReadonlyArray<string>) =>
          context.runCli(argv).pipe(
            Effect.map((result) => {
              expect(result.exitCode, result.stdout + result.stderr).toBe(0);
              return result.stdout.trim();
            }),
          );
        // Hexadecimal, because a client that garbles text on the way in restores it on the way out.
        const storedBytes = (value: string) =>
          `${[...value].length}\t${Buffer.from(value).toString("hex").toUpperCase()}`;
        yield* run(["start"]);
        for (const { service, client } of [
          { service: "database", client: "mysql" },
          { service: "legacy", client: "mariadb" },
        ]) {
          const stored = run([client, "-N", "-e", "SELECT CHAR_LENGTH(word), HEX(word) FROM words"]);
          const load = (file: string) => ["db:import", file, "--service", service, "--yes"];

          yield* run(load("utf8.sql"));
          expect(yield* stored).toBe(storedBytes(text));
          expect(yield* run([client, "-N", "-e", `SELECT word FROM words WHERE word = '${text}'`])).toBe(
            text,
          );

          yield* run([client, "-e", "DROP TABLE words"]);
          const child = yield* context.startCli([client], { stdin: "pipe" });
          yield* child.write(utf8);
          yield* child.closeInput;
          const piped = yield* child.result;
          expect(piped.exitCode, piped.stderr).toBe(0);
          expect(yield* stored).toBe(storedBytes(text));

          const refused = yield* context.runCli(load("latin1.sql"));
          expect(refused.exitCode).not.toBe(0);
          expect(refused.stdout + refused.stderr).toContain("ERROR 1366");
          expect(yield* stored).toBe(storedBytes(text));

          yield* run(load("named-latin1.sql"));
          expect(yield* stored).toBe(storedBytes("Café"));
        }
      }),
  },
  {
    id: "trigger-code-between-comments",
    reason:
      "A dumped trigger keeps the code between its comments through db:import and db:restore, and through the MySQL client with --comments (#3992).",
    tags: ["sql", "comments"],
    layer: "e2e",
    timeout: 600_000,
    run: (context) =>
      Effect.gen(function* () {
        const app = yield* context.fixtures.use("one-db");
        const landofile = `name: comments-${crypto.randomUUID()}
services:
  mysql:
    type: mysql:8.0
  mariadb:
    type: mariadb:11.4
`;
        // As mysqldump writes a trigger.
        const dump = `DROP TABLE IF EXISTS t;
CREATE TABLE t (v int, w int);
DELIMITER ;;
/*!50003 CREATE*/ /*!50017 DEFINER=root@localhost*/ /*!50003 TRIGGER tr BEFORE INSERT ON t FOR EACH ROW SET /* one */ NEW.v = NEW.v + 1, /* two */ NEW.w = 5 */;;
DELIMITER ;
`;
        // As people write one: with a block comment before DELIMITER.
        const byHand = `/* Adds up. */
DELIMITER //
CREATE PROCEDURE total() BEGIN SELECT 1; SELECT 2; END//
/* Back to normal. */
DELIMITER ;
`;
        yield* Effect.promise(async () => {
          await Bun.write(join(app, ".lando.yml"), landofile);
          await Bun.write(join(app, "dump.sql"), dump);
          await Bun.write(join(app, "by-hand.sql"), byHand);
        });
        yield* Effect.addFinalizer(() =>
          context.runCli("lando destroy --volumes --yes --format=json").pipe(
            Effect.tap((run) => Effect.sync(() => expect(run.exitCode, run.stderr).toBe(0))),
            Effect.orDie,
          ),
        );
        const run = (argv: ReadonlyArray<string>) =>
          context.runCli(argv).pipe(
            Effect.map((result) => {
              expect(result.exitCode, result.stdout + result.stderr).toBe(0);
              return result.stdout.trim();
            }),
          );
        const pipe = (argv: ReadonlyArray<string>, sql: string) =>
          Effect.gen(function* () {
            const child = yield* context.startCli(argv, { stdin: "pipe" });
            yield* child.write(sql);
            yield* child.closeInput;
            const piped = yield* child.result;
            expect(piped.exitCode, piped.stdout + piped.stderr).toBe(0);
          });
        yield* run(["start"]);
        for (const service of ["mysql", "mariadb"]) {
          const query = (sql: string) => run([service, "-N", "-e", sql]);
          const body = query(
            "SELECT ACTION_STATEMENT FROM information_schema.TRIGGERS WHERE TRIGGER_NAME = 'tr'",
          );
          const whole = "SET /* one */ NEW.v = NEW.v + 1, /* two */ NEW.w = 5";
          const target = ["--service", service, "--yes"];

          yield* run(["db:import", "dump.sql", ...target]);
          expect(yield* body).toBe(whole);

          yield* run(["db:snapshot", "--service", service, "--label", "whole"]);
          yield* query("DROP TRIGGER tr");
          yield* run(["db:restore", "whole", ...target]);
          expect(yield* body).toBe(whole);

          yield* run(["db:import", "by-hand.sql", ...target]);
          expect(yield* query("CALL total()")).toBe("1\n2");
          yield* query("DROP PROCEDURE total");
          yield* pipe([service], byHand);
          expect(yield* query("CALL total()")).toBe("1\n2");
        }
        yield* run(["mysql", "-e", "DROP TABLE t"]);
        // The client gets the dump as it is, so the app's user would need rights for the definer.
        yield* pipe(["mysql", "--comments"], dump.replace("/*!50017 DEFINER=root@localhost*/ ", ""));
        expect(yield* run(["mysql", "-N", "-e", "INSERT INTO t VALUES (1, 1); SELECT v, w FROM t"])).toBe(
          "2\t5",
        );
      }),
  },
  {
    id: "killed-restore-recovers-on-start",
    reason:
      "A restore killed while it replaces the volume leaves all old or all new data after the next start, which says what it did (#4036).",
    tags: ["sql", "restore"],
    layer: "e2e",
    timeout: 300_000,
    run: (context) =>
      Effect.gen(function* () {
        const app = yield* context.fixtures.use("one-db");
        yield* Effect.promise(() =>
          Bun.write(
            join(app, ".lando.yml"),
            `name: killed-restore-${crypto.randomUUID()}\nservices:\n  database:\n    type: mysql\n`,
          ),
        );
        yield* Effect.addFinalizer(() =>
          context.runCli("lando destroy --volumes --yes --format=json").pipe(
            Effect.tap((run) => Effect.sync(() => expect(run.exitCode, run.stderr).toBe(0))),
            Effect.orDie,
          ),
        );
        const run = (argv: ReadonlyArray<string>) =>
          context.runCli(argv).pipe(
            Effect.map((result) => {
              expect(result.exitCode, result.stdout + result.stderr).toBe(0);
              return result;
            }),
          );
        const query = (sql: string) =>
          run(["mysql", "-N", "-e", sql]).pipe(Effect.map(({ stdout }) => stdout.trim()));
        const dataRoot = decode((yield* run(["config", "get", "userDataRoot", "--format=json"])).stdout);
        const records = join(
          Schema.decodeUnknownSync(Schema.Struct({ value: Schema.String }))(dataRoot.result).value,
          "volume-publication",
        );
        const recorded = () =>
          readdir(records).then(
            (names) => names.filter((n) => n.endsWith(".json")),
            () => [],
          );

        yield* run(["start"]);
        yield* query("CREATE TABLE a (v text); CREATE TABLE b (v text)");
        yield* query("INSERT INTO a VALUES ('saved'); INSERT INTO b VALUES ('saved')");
        yield* run(["db:snapshot", "--label", "saved"]);
        // Lando writes this record last before it replaces the data, and clears it when done. The record
        // can come and go between two looks, so an attempt counts only if the kill left one behind.
        // `start` and `db:snapshot` already pulled every image a restore needs.
        const deadline = Date.now() + 150_000;
        const killRestore = async () => {
          const child = Bun.spawn({
            cmd: [process.env.LANDO_SCENARIO_E2E_BINARY ?? "", "db:restore", "saved", "--yes"],
            cwd: app,
            stdin: "ignore",
            stdout: "pipe",
            stderr: "pipe",
          });
          const output = Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
          try {
            while (child.exitCode === null && Date.now() < deadline) {
              if ((await recorded()).length > 0) break;
              await Bun.sleep(5);
            }
          } finally {
            child.kill("SIGKILL");
            await child.exited;
          }
          const midSwap = child.signalCode === "SIGKILL" && (await recorded()).length === 1;
          return { midSwap, exitCode: child.exitCode, output: (await output).join("") };
        };
        let killed = false;
        const attempts: string[] = [];
        while (!killed && attempts.length < 5 && Date.now() < deadline) {
          // An attempt killed just after the swap leaves the database stopped.
          if (attempts.length > 0) yield* run(["start"]);
          yield* query("UPDATE a SET v = 'changed'; UPDATE b SET v = 'changed'");
          const attempt = yield* Effect.promise(killRestore);
          killed = attempt.midSwap;
          attempts.push(attempt.output);
          if (attempt.exitCode !== null) expect(attempt.exitCode, attempt.output).toBe(0);
        }
        expect(killed, `No restore was killed mid-swap.\n${attempts.join("\n---\n")}`).toBe(true);

        const started = yield* run(["start"]);
        const said = started.stdout + started.stderr;
        const discarded = said.includes(
          "Discarded an interrupted restore of database; its previous data is unchanged.",
        );
        // The storage helper outlives Lando, so it may have finished the swap on its own.
        const value = discarded ? "changed" : "saved";
        expect(yield* query("SELECT v FROM a UNION ALL SELECT v FROM b")).toBe(`${value}\n${value}`);
        expect(yield* Effect.promise(recorded)).toEqual([]);
        const left = yield* run(["exec", "database", "--", "ls", "-A", "/var/lib/mysql"]);
        expect(left.stdout).not.toMatch(/^\.lando-(?:import|replaced|installing)-/mu);

        const again = yield* run(["start"]);
        expect(again.stdout + again.stderr).not.toContain("interrupted restore");
      }),
  },
  {
    id: "gzip-export-preserves-routine-defaults",
    reason:
      "A direct seed can retry after an unreadable source dump. Direct seed and gzip export both carry routines and database defaults across MySQL apps (#3980).",
    tags: ["sql", "collation"],
    layer: "e2e",
    timeout: 600_000,
    run: (context) =>
      Effect.gen(function* () {
        type App = "source" | "target";
        const root = (app: App) => join(context.testDir, app);
        const run = (app: App, argv: ReadonlyArray<string>) =>
          context.runCli(argv, { cwd: root(app) }).pipe(
            Effect.map((result) => {
              expect(result.exitCode, result.stdout + result.stderr).toBe(0);
              return result.stdout.trim();
            }),
          );
        const query = (app: App, sql: string) =>
          run(app, ["exec", app, "--", "mysql", `-u${app}_user`, "-plando", "-N", "-e", sql, `${app}_db`]);

        for (const app of ["source", "target"] as const) {
          const landofile = `name: routine-defaults-${app}-${crypto.randomUUID()}
services:
  ${app}:
    type: mysql:8.4
    creds:
      user: ${app}_user
      database: ${app}_db
`;
          yield* Effect.promise(async () => {
            await mkdir(root(app));
            await Bun.write(join(root(app), ".lando.yml"), landofile);
          });
          yield* Effect.addFinalizer(() =>
            run(app, ["destroy", "--volumes", "--yes", "--format=json"]).pipe(Effect.orDie),
          );
          yield* run(app, ["start"]);
        }

        yield* query("source", "ALTER DATABASE CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci");
        yield* query(
          "source",
          "CREATE TABLE people (name varchar(20)); INSERT INTO people VALUES ('Ada'); " +
            "CREATE PROCEDURE find_person(IN p varchar(20)) SELECT COUNT(*) FROM people WHERE name = p;",
        );

        const seed = ["db:seed", "--from-path", "../source", "--from-service", "source", "--format=json"];
        yield* query(
          "source",
          "CREATE TABLE view_source (id int); " +
            "CREATE VIEW broken_people AS SELECT id FROM view_source; DROP TABLE view_source;",
        );
        const failed = yield* context.runCli(seed, { cwd: root("target") });
        expect(failed.exitCode, failed.stdout + failed.stderr).toBe(1);
        expect(terminal(failed.stdout).error).toMatchObject({
          _tag: "DataTransferError",
          operation: "execStream",
          reason: "exit",
          stderrTail: expect.stringContaining("broken_people"),
        });
        expect(
          yield* query(
            "target",
            "SELECT @@collation_database, (SELECT COUNT(*) FROM information_schema.TABLES " +
              "WHERE TABLE_SCHEMA = DATABASE());",
          ),
        ).toBe("utf8mb4_0900_ai_ci\t0");

        yield* query("source", "DROP VIEW broken_people");
        const seeded = terminal(yield* run("target", seed));
        expect(seeded.result).toMatchObject({
          seedStatus: "seeded",
          dumpAdjustments: expect.arrayContaining([{ kind: "definer", count: 1 }]),
        });
        expect(yield* query("target", "CALL find_person('ada')")).toBe("1");
        expect(yield* query("target", "SELECT @@collation_database")).toBe("utf8mb4_unicode_ci");

        // Clear the seed's results so the gzip import can't pass by leaving them in place.
        yield* query(
          "target",
          "DROP PROCEDURE find_person; DROP TABLE people; " +
            "ALTER DATABASE CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci;",
        );
        const dump = join(root("source"), "people.sql.gz");
        yield* run("source", ["db:export", dump, "--service", "source"]);
        const prefix = yield* Effect.promise(() => Bun.file(dump).slice(0, 2).bytes());
        expect([...prefix]).toEqual([0x1f, 0x8b]);
        yield* run("target", ["db:import", dump, "--service", "target", "--yes"]);

        expect(yield* query("target", "CALL find_person('ada')")).toBe("1");
        expect(
          yield* query(
            "target",
            "CREATE TABLE later_people (name varchar(20)); " +
              "SELECT TABLE_COLLATION FROM information_schema.TABLES " +
              "WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'later_people';",
          ),
        ).toBe("utf8mb4_unicode_ci");
      }),
  },
  {
    id: "mysql97-export",
    reason:
      "Stock MySQL 9.7 exports a row as the app user without a masking-policy permission error (#4278).",
    tags: ["sql"],
    layer: "e2e",
    timeout: 300_000,
    run: (context) =>
      Effect.gen(function* () {
        const app = yield* context.fixtures.use("one-db");
        yield* Effect.promise(() =>
          Bun.write(
            join(app, ".lando.yml"),
            `name: mysql97-export-${crypto.randomUUID()}\nservices:\n  database:\n    type: mysql:9.7\n`,
          ),
        );
        yield* Effect.addFinalizer(() =>
          context.runCli("lando destroy --volumes --yes --format=json").pipe(
            Effect.tap((run) => Effect.sync(() => expect(run.exitCode, run.stderr).toBe(0))),
            Effect.orDie,
          ),
        );
        const started = yield* context.runCli("lando start --format=json");
        expect(started.exitCode, started.stdout + started.stderr).toBe(0);
        const inserted = yield* context.runCli([
          "mysql",
          "-e",
          "CREATE TABLE people (id int); INSERT INTO people VALUES (4278);",
        ]);
        expect(inserted.exitCode, inserted.stdout + inserted.stderr).toBe(0);

        const exported = yield* context.runCli("lando db:export dump.sql --format=json");
        expect(exported.exitCode, exported.stdout + exported.stderr).toBe(0);
        expect(terminal(exported.stdout)).toMatchObject({ ok: true });
        const clientStderr = exported.stdout
          .trimEnd()
          .split("\n")
          .flatMap((line) => {
            const frame = decode(line);
            return frame._tag === "stderr" && typeof frame.chunk === "string" ? [frame.chunk] : [];
          })
          .join("");
        expect(clientStderr + exported.stderr).not.toContain("column_masking_policy");

        const dump = yield* Effect.promise(() => Bun.file(join(app, "dump.sql")).text());
        expect(dump).toMatch(/INSERT INTO `people` VALUES\s*\(4278\);/u);
        expect(dump.trimEnd()).toMatch(/\n-- Dump completed(?: on [^\n]*)?$/u);
      }),
  },
  {
    id: "collations-between-mysql-and-mariadb",
    reason:
      "Verify dumps load in both directions with the closest collations and without modes the server lacks or the source database's name, and leave row data alone.",
    tags: ["sql", "collation"],
    layer: "e2e",
    timeout: 600_000,
    run: (context) =>
      Effect.gen(function* () {
        const refusedApp = yield* context.fixtures.use("refused-dump");
        const app = yield* context.fixtures.use("collation-dumps");
        const landofile = join(app, ".lando.yml");
        yield* Effect.promise(async () => {
          const authored = await Bun.file(landofile).text();
          await Bun.write(
            landofile,
            authored.replace("collation-dumps", `collations-${crypto.randomUUID()}`),
          );
          const dump = await Bun.file(join(app, "from-mysql.sql")).bytes();
          await Bun.write(join(app, "from-mysql.sql.gz"), gzipSync(dump));
          await Bun.write(join(app, "japanese.sql"), Bun.file(join(refusedApp, "dump.sql")));
        });
        yield* Effect.addFinalizer(() =>
          context.runCli("lando destroy --volumes --yes --format=json").pipe(
            Effect.tap((run) => Effect.sync(() => expect(run.exitCode, run.stderr).toBe(0))),
            Effect.orDie,
          ),
        );
        const envelope = (argv: ReadonlyArray<string>, exitCode = 0) =>
          context.runCli([...argv, "--format=json"]).pipe(
            Effect.map((run) => {
              expect(run.exitCode, run.stdout + run.stderr).toBe(exitCode);
              return terminal(run.stdout);
            }),
          );
        const query = (service: string, sql: string) => {
          const client = service === "mysql" ? "mysql" : "mariadb";
          return context
            .runCli(["exec", service, "--", client, "-ulando", "-plando", "-N", "-r", "-e", sql, "shop"])
            .pipe(
              Effect.map((run) => {
                expect(run.exitCode, run.stderr).toBe(0);
                return run.stdout.trimEnd();
              }),
            );
        };
        const stored = (service: string) =>
          Effect.all({
            table: query(
              service,
              "SELECT TABLE_COLLATION FROM information_schema.TABLES WHERE TABLE_SCHEMA = 'shop'",
            ),
            column: query(
              service,
              "SELECT COLLATION_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = 'shop' AND COLUMN_NAME = 'body'",
            ),
            body: query(service, "SELECT body FROM notes"),
          });
        const empty = (service: string) => query(service, "DROP TABLE notes");
        const snapshotIds = envelope(["db:snapshots", "--service", "mariadb"]).pipe(
          Effect.map((listed) => decodeSnapshots(listed.result).snapshots.map(({ id }) => id)),
        );
        const pair = (from: string, to: string, basis: "alias" | "approximation", count = 1) => ({
          kind: "collation",
          from,
          to,
          basis,
          count,
        });
        const intoMariadb = [
          pair("utf8mb4_0900_ai_ci", "utf8mb4_uca1400_nopad_ai_ci", "alias"),
          pair("utf8mb4_0900_as_cs", "utf8mb4_uca1400_nopad_as_cs", "alias", 3),
        ];
        const storedInMariadb = {
          table: "utf8mb4_uca1400_nopad_ai_ci",
          column: "utf8mb4_uca1400_nopad_as_cs",
          body: "it's\n) COLLATE=utf8mb4_0900_ai_ci;",
        };
        const importFile = (file: string, service: string) => [
          "db:import",
          file,
          "--service",
          service,
          "--yes",
        ];
        yield* envelope(["start"]);

        const zipped = yield* envelope(importFile("from-mysql.sql.gz", "mariadb"));
        expect(zipped.result).toMatchObject({ dumpAdjustments: intoMariadb });
        expect(zipped.warnings).toMatchObject(
          intoMariadb.map(({ from, to, basis, count }) => ({
            code: "LANDO_DUMP_COLLATION_REPLACED",
            context: { service: "mariadb", from, to, basis, count: String(count) },
          })),
        );
        expect(yield* stored("mariadb")).toEqual(storedInMariadb);
        expect(yield* query("mariadb", "SELECT same('é'), COLLATION(same('é'))")).toBe(
          "é\tutf8mb4_uca1400_nopad_as_cs",
        );

        yield* empty("mariadb");
        const child = yield* context.startCli([...importFile("-", "mariadb"), "--format=json"], {
          stdin: "pipe",
        });
        yield* child.write(yield* Effect.promise(() => Bun.file(join(app, "from-mysql.sql")).text()));
        yield* child.closeInput;
        const piped = yield* child.result;
        expect(piped.exitCode, piped.stdout + piped.stderr).toBe(0);
        expect(terminal(piped.stdout).result).toMatchObject({ dumpAdjustments: intoMariadb });
        expect(yield* stored("mariadb")).toEqual(storedInMariadb);

        const before = yield* snapshotIds;
        expect(before.length).toBeGreaterThan(0);
        const refused = yield* envelope(importFile("japanese.sql", "mariadb"), 1);
        expect(refused.error).toMatchObject({
          _tag: "SqlDumpIncompatibleError",
          feature: "collation",
          missing: "utf8mb4_ja_0900_as_cs",
          reason: "unsupported",
        });
        expect(yield* snapshotIds).toEqual(before);
        expect(yield* stored("mariadb")).toEqual(storedInMariadb);

        const intoMysql = yield* envelope(importFile("from-mariadb.sql", "mysql"));
        expect(intoMysql.result).toMatchObject({
          dumpAdjustments: [
            { kind: "sandbox-line", count: 1 },
            pair("utf8mb4_uca1400_ai_ci", "utf8mb4_0900_ai_ci", "approximation", 2),
            pair("utf8mb4_uca1400_nopad_ai_ci", "utf8mb4_0900_ai_ci", "alias"),
          ],
        });
        expect(yield* stored("mysql")).toEqual({
          table: "utf8mb4_0900_ai_ci",
          column: "utf8mb4_0900_ai_ci",
          body: "it's\n) COLLATE=utf8mb4_uca1400_ai_ci;",
        });

        expect(yield* query("mysql", "SELECT same('é'), COLLATION(same('é'))")).toBe("é\tutf8mb4_0900_ai_ci");

        // A parameter has the database's default collation, which the column has to match.
        expect(yield* query("mysql", "CALL titled('lando')")).toBe("1");

        for (const service of ["mysql", "mariadb"]) {
          const renamed = yield* envelope(importFile("renamed-database.sql", service));
          expect(renamed.result).toMatchObject({
            dumpAdjustments: [
              { kind: "definer", count: 2 },
              { kind: "database-name", count: 4 },
            ],
          });
          expect(yield* query(service, "SELECT label FROM stock; CALL stock_count()")).toBe(
            "ALTER DATABASE `production` CHARACTER SET utf8mb4 COLLATE utf8mb4_bin ;\n1",
          );
          const created =
            "SELECT DATABASE_COLLATION FROM information_schema.TRIGGERS WHERE TRIGGER_NAME = 'stock_label'; " +
            "SELECT DATABASE_COLLATION FROM information_schema.ROUTINES WHERE ROUTINE_NAME = 'stock_count'; " +
            "SELECT @@collation_database";
          expect(yield* query(service, created)).toBe(
            "utf8mb4_general_ci\nutf8mb4_general_ci\nutf8mb4_unicode_ci",
          );
          // Both statements around the trigger's second comment are still there.
          expect(
            yield* query(
              service,
              "INSERT INTO stock VALUES (2, ' a '); SELECT label FROM stock WHERE id = 2",
            ),
          ).toBe("a!");
          yield* query(service, "DROP TABLE stock");
        }

        const objects = yield* envelope(importFile("objects-from-mariadb.sql", "mysql"));
        expect(objects.result).toMatchObject({
          dumpAdjustments: [
            { kind: "sandbox-line", count: 1 },
            { kind: "definer", count: 2 },
            { kind: "sql-mode", mode: "NO_AUTO_CREATE_USER", count: 2 },
          ],
        });
        expect(objects.warnings).toEqual([]);
        expect(yield* query("mysql", "SELECT note FROM orders; CALL order_count()")).toBe(
          "SET sql_mode = 'NO_AUTO_CREATE_USER' ;\n1",
        );
        expect(
          yield* query("mysql", "INSERT INTO orders VALUES (2, 'a'); SELECT note FROM orders WHERE id = 2"),
        ).toBe("A");

        const oracle = yield* envelope(importFile("oracle.sql", "mysql"), 1);
        expect(oracle.error).toMatchObject({
          _tag: "SqlDumpIncompatibleError",
          feature: "sql-mode",
          missing: "ORACLE",
          reason: "unsupported",
        });
        yield* envelope(importFile("oracle.sql", "mariadb"));
        expect(yield* query("mariadb", "CALL greet('you')")).toBe("hello you");

        const seed = (file: string) => ["db:seed", file, "--service", "fresh"];
        const rejected = yield* envelope(seed("japanese.sql"), 1);
        expect(rejected.error).toMatchObject({ _tag: "SqlDumpIncompatibleError" });
        const seeded = yield* envelope(seed("from-mysql.sql"));
        expect(seeded.result).toMatchObject({ seedStatus: "seeded", dumpAdjustments: intoMariadb });
        expect(yield* stored("fresh")).toEqual(storedInMariadb);
      }),
  },
];
