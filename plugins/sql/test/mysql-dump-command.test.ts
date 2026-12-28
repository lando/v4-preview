import { expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dumpCommand } from "../src/families.ts";

const creds = { user: "app user '$name'", database: "--app db; 'literal' $name", port: 3306 } as const;
const maskingHelp = "  --masking-policies  Dump masking policies as logical definitions";
const posixTest = test.skipIf(process.platform === "win32");

const runDump = (help: string, failure?: { readonly exitCode: number; readonly stderr: string }) => {
  const root = mkdtempSync(join(tmpdir(), "sql-mysql-dump-"));
  try {
    const client = join(root, "mysqldump");
    writeFileSync(
      client,
      `#!/bin/sh
for arg in "$@"; do
  if [ "$arg" = --help ]; then
    printf '%s\\n' "$DUMP_HELP"
    exit 0
  fi
done
printf '%s\\n' "$@"
printf '%s' "$DUMP_STDERR" >&2
exit "$DUMP_EXIT"
`,
    );
    chmodSync(client, 0o700);
    const result = Bun.spawnSync([...dumpCommand("mysql", creds)], {
      env: {
        ...process.env,
        PATH: `${root}:${process.env.PATH ?? ""}`,
        DUMP_HELP: help,
        DUMP_STDERR: failure?.stderr ?? "",
        DUMP_EXIT: String(failure?.exitCode ?? 0),
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    return { exitCode: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
};

posixTest.each([
  { version: "9.7.4", helpOption: maskingHelp, skipsMasking: true },
  { version: "8.4.13", helpOption: "", skipsMasking: false },
] as const)("mysqldump $version skips masking policies only when supported (#4278)", (client) => {
  const helpHeader = `mysqldump ${client.version} help`;
  const { exitCode, stdout, stderr } = runDump(`${helpHeader}\n${client.helpOption}`);
  const args = stdout.split("\n");

  expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" });
  expect(args).not.toContain(helpHeader);
  expect(args).not.toContain(maskingHelp);
  expect(args).toContain(creds.user);
  expect(args.slice(args.indexOf("--"))).toEqual(["--", creds.database, ""]);
  expect(args.includes("--skip-masking-policies")).toBe(client.skipsMasking);
  expect(stdout).not.toMatch(/^--loose-(?:skip-)?masking-policies(?:=|$)/mu);
});

posixTest("mysqldump preserves the client's nonzero exit status and stderr (#4278)", () => {
  const failure = { exitCode: 23, stderr: "mysqldump: Lost connection while dumping table 't'\n" };

  const { exitCode, stderr } = runDump(maskingHelp, failure);

  expect({ exitCode, stderr }).toEqual(failure);
});
