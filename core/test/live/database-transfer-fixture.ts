import { expect } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DestroyAppResult } from "@lando/sdk/schema";
import { Effect, Schema } from "effect";
import { FIXTURE_CLI_TIMEOUT_MS, decodeInfoCliEnvelope, runFixtureCli } from "./convergence-cli.ts";

export const databaseJourneyTimeout = 30 * 120_000 + 60_000;
const cliEntry = resolve(import.meta.dir, "../../bin/lando.ts");

// The shared child runner owns process cleanup; this fixture adds database-only
// secret-safe artifacts and app/snapshot teardown, which that runner does not own.
export interface DatabaseTransferCliResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly artifact: string;
}

type MssqlTransferSuite = "transfer-failure" | "transfer-roundtrip";

export interface DatabaseTransferFixture {
  readonly root: string;
  readonly name: string;
  readonly secretId: string;
  readonly password: string;
  readonly wrongPassword: string;
  readonly marker: string;
  readonly invalidBackup: string;
  readonly lando: (
    args: readonly string[],
    credential?: string,
    timeoutMs?: number,
    mssql2022FirstStartSuite?: MssqlTransferSuite,
  ) => Promise<DatabaseTransferCliResult>;
  readonly cleanup: () => Promise<void>;
}

export interface DatabaseTransferFixtureOptions {
  /** Extra child environment, such as private Lando roots and a provider socket. */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Runs after a successful purge, before the private app root is removed. */
  readonly afterDestroy?: (destroyed: DestroyAppResult) => Promise<void>;
}

export const databaseTransferFixture = async (
  label: string,
  options: DatabaseTransferFixtureOptions = {},
): Promise<DatabaseTransferFixture> => {
  const root = await mkdtemp(join(tmpdir(), `lando-${label}-`));
  const name = `${label}-${crypto.randomUUID().slice(0, 8)}`;
  // An external root is caller-owned and survives app cleanup, including on failure.
  const artifactRoot = process.env.LANDO_TEST_ARTIFACT_ROOT || root;
  const secretId = `DB_TRANSFER_${crypto.randomUUID().replaceAll("-", "_")}`;
  const password = `DbTransfer!9-${crypto.randomUUID()}`;
  const wrongPassword = `WrongTransfer!9-${crypto.randomUUID()}`;
  const marker = `row-${crypto.randomUUID()}`;
  const invalidBackup = `invalid-backup-${crypto.randomUUID()}`;
  const redact = (text: string) =>
    [password, wrongPassword, marker, invalidBackup].reduce(
      (safe, value) => safe.replaceAll(value, "[redacted]"),
      text,
    );
  let invocation = 0;
  const lando = async (
    args: readonly string[],
    credential = password,
    timeoutMs = FIXTURE_CLI_TIMEOUT_MS,
    mssql2022FirstStartSuite?: MssqlTransferSuite,
  ): Promise<DatabaseTransferCliResult> => {
    const binary = process.env.LANDO_SCENARIO_E2E_BINARY;
    const { BUN_BE_BUN: _bunBeBun, ...inherited } = process.env;
    const command = [...(binary === undefined ? [process.execPath, cliEntry] : [binary]), ...args];
    const env = { ...inherited, ...options.env, [`LANDO_SECRET_${secretId}`]: credential };
    const started = performance.now();
    const result = await Effect.runPromise(runFixtureCli(command, root, env, timeoutMs));
    const elapsedMs = Math.round(performance.now() - started);
    if (mssql2022FirstStartSuite !== undefined) {
      try {
        console.log(
          "MSSQL_FRESH_FIXTURE_FIRST_START",
          JSON.stringify({
            suite: mssql2022FirstStartSuite,
            version: "2022",
            elapsedMs,
            timeoutMs,
            exitCode: result.exitCode,
          }),
        );
      } catch {
        // Reporting must not replace the settled command result or fixture errors.
      }
    }
    const artifact = join(artifactRoot, `${name}-cli-${++invocation}.json`);
    await Bun.write(artifact, redact(JSON.stringify({ args, timeoutMs, elapsedMs, ...result })));
    for (const secret of [password, wrongPassword]) {
      expect((result.stdout + result.stderr).includes(secret), `Credential disclosed; ${artifact}`).toBe(
        false,
      );
    }
    return { ...result, artifact };
  };
  console.log("DATABASE_TRANSFER_CREATED", JSON.stringify({ name, root }));
  return {
    root,
    name,
    secretId,
    password,
    wrongPassword,
    marker,
    invalidBackup,
    lando,
    async cleanup() {
      console.log("DATABASE_TRANSFER_CLEANUP_PENDING", JSON.stringify({ name, root }));
      const result = await lando(["destroy", "--purge", "--yes", "--format=json"]);
      console.log(
        "DATABASE_TRANSFER_CLEANUP_RESULT",
        JSON.stringify({ name, root, exitCode: result.exitCode, artifact: result.artifact }),
      );
      expect(result.exitCode, `Retained app/snapshots: ${name}; cwd: ${root}; ${result.artifact}`).toBe(0);
      const envelope = decodeInfoCliEnvelope(result.stdout);
      expect(envelope.ok, result.artifact).toBe(true);
      const destroyed = Schema.decodeUnknownSync(DestroyAppResult)(envelope.result);
      try {
        await options.afterDestroy?.(destroyed);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
      console.log("DATABASE_TRANSFER_CLEANED", JSON.stringify({ name, root }));
    },
  };
};

// Hosted runners can exceed two minutes pulling and initializing SQL Server 2022.
export const coldStartMssql = (
  fixture: DatabaseTransferFixture,
  version: "2019" | "2022",
  suite: MssqlTransferSuite,
) =>
  fixture.lando(
    ["start", "--format=json"],
    fixture.password,
    version === "2022" ? 300_000 : undefined,
    version === "2022" ? suite : undefined,
  );

export const mssqlTransferLandofile = (fixture: DatabaseTransferFixture, version: "2019" | "2022") =>
  [
    `name: ${fixture.name}`,
    "runtime: 4",
    "provider: lando",
    "router:",
    "  enabled: false",
    "services:",
    "  database:",
    `    type: mssql:${version}`,
    "    home: false",
    "    appMount: false",
    "    creds:",
    "      user: sa",
    "      database: transfer_journey",
    `      password: \${secret:${fixture.secretId}}`,
    "  consumer:",
    "    type: compose",
    `    image: mcr.microsoft.com/mssql/server:${version}-latest`,
    "    home: false",
    "    appMount: false",
    "    command: [sleep, infinity]",
    "    environment:",
    '      SQLCMDUSER: "{{ services.database.creds.user }}"',
    '      SQLCMDPASSWORD: "{{ services.database.creds.password }}"',
    '      SQLCMDDBNAME: "{{ services.database.creds.database }}"',
    "tooling:",
    "  consumer-query:",
    "    service: consumer",
    "    cmd:",
    "      - sh",
    "      - -c",
    `      - 'exec /opt/mssql-tools18/bin/sqlcmd -S database,1433 -U "$SQLCMDUSER" -d "$SQLCMDDBNAME" -C -b -r1 -h -1 -W -Q "$1"'`,
    "      - consumer-query",
    "",
  ].join("\n");
