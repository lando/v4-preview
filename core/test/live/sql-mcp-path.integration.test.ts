import { expect, test } from "bun:test";
import { mkdir, realpath, symlink } from "node:fs/promises";
import { join } from "node:path";
import { ScenarioContextFactory, resolveLiveProviderSocket } from "@lando/core/testing";
import { Effect, Schema } from "effect";

const socket = resolveLiveProviderSocket();
const decode = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.JsonObject));

// Provider-backed MCP dialogues need a compiled CLI child. Keep this proof with the
// database guide's fixture and scenario context until colocated guide cases can run it.
test.skipIf(socket === undefined && process.env.LANDO_GUIDE_E2E !== "1")(
  "SQL MCP paths resolve from an aliased per-call appPath, not the server cwd",
  async () => {
    expect(socket, "Set LANDO_TEST_PODMAN_SOCKET to an answering provider socket").toBeDefined();
    await Effect.runPromise(
      ScenarioContextFactory.e2e(
        { guideId: "db-import-export", scenarioId: "mcp-invocation-path", render: false },
        (context) =>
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
            const send = (message: object) =>
              child.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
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
            expect(yield* Effect.promise(() => Bun.file(join(nested, "database.sql.gz")).exists())).toBe(
              true,
            );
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
      ),
    );
  },
  240_000,
);
