import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MSSQL_ERROR_LOG_ENV,
  MSSQL_LOG_BOOT_STARTED,
  MSSQL_LOG_READY,
  MSSQL_LOG_RECOVERY_COMPLETE,
} from "@lando/sdk/database-creds";
import { mssqlHealthcheck } from "../src/services/mssql-healthcheck.ts";

const saLoginFailed = "Sqlcmd: Error: Microsoft ODBC Driver 18 for SQL Server : Login failed for user 'sa'..";
const password = 'literal " password';
const REPLY =
  'test "$SQLCMDPASSWORD" = "$EXPECTED_PASSWORD" || exit 91; printf "%s\\n" "$CLIENT_DIAGNOSTIC" >&2; exit "$CLIENT_STATUS"';

const banner = `2026-01-01 00:00:00.01 Server      ${MSSQL_LOG_BOOT_STARTED} base (=7). This is an informational message only.`;
const ready = `2026-01-01 00:00:01.10 spid9s     ${MSSQL_LOG_READY}. This is an informational message; no user action is required.`;
const recovery = `2026-01-01 00:00:01.40 spid9s     ${MSSQL_LOG_RECOVERY_COMPLETE}. This is an informational message only. No user action is required.`;
const logText = (...lines: readonly string[]) => `${lines.join("\n")}\n`;
const recoveredBoot = logText(banner, ready, recovery);

/** Runs the real healthcheck argv with the sqlcmd client replaced by a scripted reply. */
const healthcheck = async (
  env: Readonly<Record<string, string>>,
): Promise<{ exit: number; stdout: string; stderr: string }> => {
  const argv = mssqlHealthcheck(1433);
  const proc = Bun.spawn([...argv.slice(0, 4), "/bin/sh", "-c", REPLY], {
    env: { MSSQL_SA_PASSWORD: password, EXPECTED_PASSWORD: password, ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exit] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { exit, stdout, stderr };
};

/** Runs the healthcheck against a log file holding `contents`, or against a path with no file. */
const healthcheckAgainst = async (contents: string | Uint8Array | undefined, message: string) => {
  const root = await mkdtemp(join(tmpdir(), "lando-mssql-healthcheck-"));
  try {
    const path = join(root, "errorlog");
    if (contents !== undefined) await writeFile(path, contents);
    const result = await healthcheck({
      CLIENT_STATUS: "1",
      CLIENT_DIAGNOSTIC: message,
      [MSSQL_ERROR_LOG_ENV]: path,
    });
    return { exit: result.exit, silent: result.stdout + result.stderr };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
};

test.skipIf(process.platform === "win32").each([
  [0, "", 0],
  [1, saLoginFailed, 0],
  [1, "Sqlcmd: Error: Microsoft ODBC Driver 18 for SQL Server : Login failed for user 'other'..", 1],
  [1, "Login failed for user 'sa'", 1],
  [1, "Login timeout expired", 1],
  [127, "sqlcmd: not found", 1],
] as const)("classifies sqlcmd exit %p and diagnostic %s", async (status, message, expected) => {
  const root = await mkdtemp(join(tmpdir(), "lando-mssql-healthcheck-"));
  try {
    const log = join(root, "errorlog");
    await writeFile(log, recoveredBoot);
    const result = await healthcheck({
      CLIENT_STATUS: String(status),
      CLIENT_DIAGNOSTIC: message,
      [MSSQL_ERROR_LOG_ENV]: log,
    });
    expect(result).toEqual({ exit: expected, stdout: "", stderr: "" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

/** The expected verdicts are the oracle: the healthcheck runs the real fragment and must match. */
test.skipIf(process.platform === "win32").each([
  ["this boot never reported recovery", logText(banner, ready), false],
  ["this boot recovered after its ready line", recoveredBoot, true],
  // A fast boot finishes recovery first and logs both lines in the same instant.
  ["this boot recovered before its ready line", logText(banner, recovery, ready), true],
  ["this boot recovered but never reported ready", logText(banner, recovery), false],
  ["recovery only preceded a later start banner", logText(banner, ready, recovery, banner), false],
  [
    "recovery preceded a later boot that is only ready",
    logText(banner, recovery, ready, banner, ready),
    false,
  ],
  // A restarted server starts a fresh file, so an earlier incarnation's recovery is not this boot.
  ["recovery only in the rotated incarnation", logText(ready, recovery), false],
  // One awk rule per marker reads a line, so markers sharing a line cannot be ordered against each other.
  ["every marker shared one line", logText(`${banner} ${ready} ${recovery}`), false],
  ["the log is empty", "", false],
] as const)("classifies a refused sa login when %s", async (_case, log, recovered) => {
  const result = await healthcheckAgainst(log, saLoginFailed);
  expect({ exit: result.exit, silent: result.silent }).toEqual({
    exit: recovered ? 0 : 1,
    silent: "",
  });
});

const utf16le = (text: string, bom: boolean) => {
  const body = Buffer.from(text.replaceAll("\n", "\r\n"), "utf16le");
  return bom ? Buffer.concat([Buffer.from([0xff, 0xfe]), body]) : body;
};

test.skipIf(process.platform === "win32").each([
  ["recovered, with the byte-order mark", recoveredBoot, true, true],
  ["recovered, without a byte-order mark", recoveredBoot, false, true],
  ["ready but not recovered", logText(banner, ready), true, false],
  ["a later start banner clears an earlier recovery", logText(banner, ready, recovery, banner), true, false],
] as const)("a UTF-16LE error log is %s", async (_case, text, bom, recovered) => {
  const result = await healthcheckAgainst(utf16le(text, bom), saLoginFailed);
  expect({ exit: result.exit, silent: result.silent }).toEqual({
    exit: recovered ? 0 : 1,
    silent: "",
  });
});

test.skipIf(process.platform === "win32")("a missing log is not recovered", async () => {
  expect(await healthcheckAgainst(undefined, saLoginFailed)).toEqual({ exit: 1, silent: "" });
});

test.skipIf(process.platform === "win32")("a log the fragment cannot read is not recovered", async () => {
  // A directory passes the readability guard and then fails the read itself, which is unreadable.
  const root = await mkdtemp(join(tmpdir(), "lando-mssql-healthcheck-"));
  try {
    const result = await healthcheck({
      CLIENT_STATUS: "1",
      CLIENT_DIAGNOSTIC: saLoginFailed,
      [MSSQL_ERROR_LOG_ENV]: root,
    });
    expect({ exit: result.exit, silent: result.stdout + result.stderr }).toEqual({ exit: 1, silent: "" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
