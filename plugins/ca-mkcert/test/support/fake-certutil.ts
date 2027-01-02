import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { readFile, readlink } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { ProcessResult, ProcessRunner, ProcessSpawnOptions } from "@lando/sdk/services";
import { type Context, Effect, Stream } from "effect";

import { certificateFields } from "../../src/nss-store.ts";

export interface NssEntry {
  readonly nickname: string;
  /** `SSL,S/MIME,JAR/XPI` trust attributes. */
  readonly trust: string;
  readonly pem: string;
  /** The trust record `-A` wrote: NSS 3.114+ writes `pkcs11`, which older NSS cannot read, unless told otherwise. */
  readonly trustRecord?: "nss" | "pkcs11";
  readonly unsigned?: boolean;
}

export interface FakeCertutil {
  readonly service: Context.Service.Shape<typeof ProcessRunner>;
  /** Every certutil run, with `-d` naming the directory that really holds the database. */
  readonly calls: () => ReadonlyArray<{ readonly cmd: string; readonly args: ReadonlyArray<string> }>;
  /** The directories certutil was pointed at. */
  readonly opened: () => ReadonlyArray<string>;
  /** Each `pkcs11.txt` NSS read, whose `library=` lines it loads into the certutil process. */
  readonly moduleConfigs: () => ReadonlyArray<string>;
  readonly entries: (dir: string) => ReadonlyArray<NssEntry> | undefined;
  readonly replaceEntries: (dir: string, entries?: readonly NssEntry[]) => void;
}

const BAD_DATABASE = "certutil: function failed: SEC_ERROR_BAD_DATABASE: security library: bad database.";

/** The subset of NSS's SQL format used by these fixtures. Real certutil is the integration oracle. */
export const writeNssFixture = (dir: string, entries: ReadonlyArray<NssEntry> = []) => {
  mkdirSync(dir, { recursive: true });
  using cert = new Database(join(dir, "cert9.db"));
  using key = new Database(join(dir, "key4.db"));
  cert.run(`CREATE TABLE IF NOT EXISTS nssPublic
    (id INTEGER PRIMARY KEY, a0 BLOB, a3 BLOB, a11 BLOB, a101 BLOB, a81 BLOB, a82 BLOB,
      ace536358 BLOB, ace5363b4 BLOB, a62c BLOB, a635 BLOB, a8c BLOB);
    CREATE INDEX IF NOT EXISTS issuer ON nssPublic(a81, a82);
    CREATE INDEX IF NOT EXISTS subject ON nssPublic(a101);
    DELETE FROM nssPublic;`);
  key.run(
    `CREATE TABLE IF NOT EXISTS metaData(id TEXT PRIMARY KEY, item1 BLOB, item2 BLOB);
     DELETE FROM metaData WHERE id <> 'password';
     INSERT OR IGNORE INTO metaData(id,item1,item2) VALUES('password',randomblob(20),x'01');`,
  );
  const inserted = new Set<string>();
  for (const { nickname, pem, trust, trustRecord, unsigned } of entries) {
    const { der, subject, issuer, serial } = certificateFields(pem);
    const blob = (value: string) => Buffer.from(value, "hex");
    if (!inserted.has(pem)) {
      cert.run("INSERT INTO nssPublic(a0,a3,a11,a101,a81,a82) VALUES(?,?,?,?,?,?)", [
        blob("00000001"),
        Buffer.from(nickname),
        der,
        subject,
        issuer,
        serial,
      ]);
      inserted.add(pem);
    }
    const [tls] = trust.split(",");
    if (trust === ",,") continue;
    const modern = trustRecord === "pkcs11";
    const trusted = tls?.includes("C") === true;
    const distrusted = tls?.includes("p") === true;
    const trustValue = modern
      ? trusted
        ? "00000002"
        : distrusted
          ? "00000003"
          : "00000004"
      : trusted
        ? "ce534352"
        : distrusted
          ? "ce53435a"
          : "ce534353";
    const hash = createHash(modern ? "sha256" : "sha1")
      .update(der)
      .digest();
    const { lastInsertRowid } = modern
      ? cert.run("INSERT INTO nssPublic(a0,a81,a82,a62c,a635,a8c) VALUES(?,?,?,?,?,?)", [
          blob("0000000b"),
          issuer,
          serial,
          blob(trustValue),
          hash,
          blob("00000250"),
        ])
      : cert.run("INSERT INTO nssPublic(a0,a81,a82,ace536358,ace5363b4) VALUES(?,?,?,?,?)", [
          blob("ce534353"),
          issuer,
          serial,
          blob(trustValue),
          hash,
        ]);
    if (unsigned !== true) {
      key.run("INSERT INTO metaData(id,item1) VALUES(?,?)", [
        `sig_cert_${lastInsertRowid.toString(16).padStart(8, "0")}_${modern ? "0000062c" : "ce536358"}`,
        blob("01"),
      ]);
    }
  }
};

/**
 * The certutil writer over SQLite fixtures. Unexpected reads and runs without a timeout fail.
 */
export const makeFakeCertutil = (
  databases: Readonly<Record<string, ReadonlyArray<NssEntry>>> = {},
  options: {
    readonly addError?: string;
    readonly afterAdd?: (dir: string) => void;
    readonly exitAfterAdd?: "timeout" | "hang";
    readonly fallback?: Context.Service.Shape<typeof ProcessRunner>;
  } = {},
): FakeCertutil => {
  const state = new Map(Object.entries(databases).map(([dir, entries]) => [dir, [...entries]]));
  for (const [dir, entries] of state) writeNssFixture(dir, entries);
  const calls: Array<{ readonly cmd: string; readonly args: ReadonlyArray<string> }> = [];
  const opened: string[] = [];
  const moduleConfigs: string[] = [];
  const replaceEntries = (dir: string, entries: readonly NssEntry[] = []) => {
    writeNssFixture(dir, entries);
    state.set(dir, [...entries]);
  };

  const answer = async ({ cmd, args, env }: ProcessSpawnOptions): Promise<ProcessResult> => {
    const given = (args[args.indexOf("-d") + 1] ?? "").replace(/^sql:/u, "");
    opened.push(given);
    const config = await readFile(join(given, "pkcs11.txt"), "utf8").catch(() => undefined);
    if (config !== undefined) moduleConfigs.push(config);
    const dir = await readlink(join(given, "cert9.db")).then(dirname, () => given);
    calls.push({ cmd, args: args.map((arg) => (arg === `sql:${given}` ? `sql:${dir}` : arg)) });
    const entries = state.get(dir);
    if (entries === undefined) return { exitCode: 255, stdout: "", stderr: BAD_DATABASE };
    const nickname = args.includes("-n") ? args[args.indexOf("-n") + 1] : undefined;
    if (args[0] === "-A") {
      const partial = options.addError?.includes("SEC_ERROR_TOKEN_NOT_LOGGED_IN") === true;
      if (options.addError !== undefined && !partial)
        return { exitCode: 255, stdout: "", stderr: options.addError };
      const pem = await readFile(args[args.indexOf("-i") + 1] ?? "", "utf8");
      const trustRecord = env?.NSS_TRUST_TYPE === "NSS" ? "nss" : "pkcs11";
      const current = entries.find((entry) => entry.pem === pem);
      const kept = entries.filter(
        (entry) => entry.pem !== pem || (entry.trustRecord ?? "nss") !== trustRecord,
      );
      kept.push({
        nickname: current?.nickname ?? nickname ?? "",
        trust: partial ? ",," : (args[args.indexOf("-t") + 1] ?? ""),
        pem,
        trustRecord,
      });
      replaceEntries(dir, kept);
      options.afterAdd?.(dir);
      return partial
        ? { exitCode: 255, stdout: "", stderr: options.addError ?? "" }
        : { exitCode: 0, stdout: "", stderr: "" };
    }
    if (args[0] === "-D") {
      const kept = entries.filter((entry) => entry.nickname !== nickname);
      replaceEntries(dir, kept);
      return { exitCode: 0, stdout: "", stderr: "" };
    }
    throw new Error(`unexpected certutil operation: ${args[0]}`);
  };

  return {
    service: {
      run: (input) => {
        const tool = basename(input.cmd);
        if (tool !== "certutil" && !(process.platform === "win32" && tool === "certutil.cmd")) {
          return options.fallback?.run(input) ?? Effect.die(new Error(`unexpected run: ${input.cmd}`));
        }
        if (input.timeoutMs === undefined) return Effect.die(new Error("certutil ran without a timeout"));
        if (input.args[0] === "-A" && options.exitAfterAdd === "hang") return Effect.never;
        if (input.args[0] === "-A" && options.exitAfterAdd === "timeout") {
          return Effect.promise(() => answer(input)).pipe(
            Effect.as({ exitCode: -1, stdout: "", stderr: "certutil did not exit before its deadline" }),
          );
        }
        return Effect.promise(() => answer(input));
      },
      stream: () => Stream.die(new Error("unused")),
      streamWithExit: () => Stream.die(new Error("unused")),
    },
    calls: () => [...calls],
    opened: () => [...opened],
    moduleConfigs: () => [...moduleConfigs],
    entries: (dir) => state.get(dir),
    replaceEntries,
  };
};
