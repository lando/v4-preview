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
import { mssqlClientShell } from "../../src/operations/database-convergence/mssql-boot.ts";

const diagnostic = "Sqlcmd: Error: Microsoft ODBC Driver 18 for SQL Server : Login failed for user 'sa'..";

const banner = `2026-01-01 00:00:00.01 Server      ${MSSQL_LOG_BOOT_STARTED} base (=7). This is an informational message only.`;
const ready = `2026-01-01 00:00:01.10 spid9s     ${MSSQL_LOG_READY}. This is an informational message; no user action is required.`;
const recovery = `2026-01-01 00:00:01.40 spid9s     ${MSSQL_LOG_RECOVERY_COMPLETE}. This is an informational message only. No user action is required.`;
const logText = (...lines: readonly string[]) => `${lines.join("\n")}\n`;
/** The same log as UTF-16LE, CRLF, with a byte-order mark. */
const utf16le = (text: string) =>
  Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text.replaceAll("\n", "\r\n"), "utf16le")]);

const run = async (options: {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
  readonly log?: Uint8Array | string;
}) => {
  const root = await mkdtemp(join(tmpdir(), "lando-mssql-client-shell-"));
  try {
    const sqlcmd = join(root, "sqlcmd");
    await writeFile(
      sqlcmd,
      `${options.stdout === "" ? "" : `printf '%s\\n' ${JSON.stringify(options.stdout)} >&1\n`}${options.stderr === "" ? "" : `printf '%s\\n' ${JSON.stringify(options.stderr)} >&2\n`}exit ${options.exitCode}
`,
      { mode: 0o755 },
    );
    const contents = options.log;
    const log = contents === undefined ? undefined : join(root, "errorlog");
    if (contents !== undefined && log !== undefined) await writeFile(log, contents);
    const shell = mssqlClientShell([sqlcmd, "-S", "localhost,1433"]);
    const proc = Bun.spawn([...shell.command], {
      env: { ...process.env, ...(log === undefined ? {} : { [MSSQL_ERROR_LOG_ENV]: log }) },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { nonce: shell.nonce, stdout, stderr, exitCode };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
};

test.skipIf(process.platform === "win32")(
  "a refused login reads this boot's log and reports a boot that has not recovered",
  async () => {
    const shell = await run({
      stdout: "",
      stderr: diagnostic,
      exitCode: 1,
      log: utf16le(logText(banner, ready)),
    });

    expect({ stdout: shell.stdout, stderr: shell.stderr, exitCode: shell.exitCode }).toEqual({
      stdout: "",
      stderr: `${diagnostic}\n${shell.nonce}=0\n`,
      exitCode: 1,
    });
  },
);

test.skipIf(process.platform === "win32").each([
  ["ready line first", logText(banner, ready, recovery)],
  ["recovery line first", logText(banner, recovery, ready)],
  ["UTF-16LE", utf16le(logText(banner, ready, recovery))],
] as const)("a refused login reports a recovered boot from the same log read, %s", async (_case, log) => {
  const shell = await run({
    stdout: "",
    stderr: diagnostic,
    exitCode: 1,
    log,
  });

  expect({ stdout: shell.stdout, stderr: shell.stderr, exitCode: shell.exitCode }).toEqual({
    stdout: "",
    stderr: `${diagnostic}\n${shell.nonce}=1\n`,
    exitCode: 1,
  });
});

test.skipIf(process.platform === "win32")(
  "a successful client session prints no verdict and needs no log",
  async () => {
    const shell = await run({ stdout: "1", stderr: "", exitCode: 0 });

    expect(shell.stdout).toBe("1\n");
    expect(shell.stderr).toBe("");
    expect(shell.exitCode).toBe(0);
  },
);

test.skipIf(process.platform === "win32")("a login timeout never reads the log", async () => {
  const shell = await run({
    stdout: "",
    stderr: "Sqlcmd: Error: Microsoft ODBC Driver 18 for SQL Server : Login timeout expired.",
    exitCode: 1,
  });

  expect(shell.stderr).toContain("Login timeout expired");
  expect(shell.stderr).not.toContain(`${shell.nonce}=`);
  expect(shell.exitCode).toBe(1);
});
