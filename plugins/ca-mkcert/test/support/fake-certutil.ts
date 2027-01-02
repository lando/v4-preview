import { readFile, readlink } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { ProcessResult, ProcessRunner, ProcessSpawnOptions } from "@lando/sdk/services";
import { type Context, Effect, Stream } from "effect";

export interface NssEntry {
  readonly nickname: string;
  /** `SSL,S/MIME,JAR/XPI` trust attributes. */
  readonly trust: string;
  readonly pem: string;
  /** The trust record `-A` wrote: NSS 3.114+ writes `pkcs11`, which older NSS cannot read, unless told otherwise. */
  readonly trustRecord?: "nss" | "pkcs11";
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
}

const BAD_DATABASE = "certutil: function failed: SEC_ERROR_BAD_DATABASE: security library: bad database.";

const listing = (entries: ReadonlyArray<NssEntry>): string =>
  [
    "",
    `${"Certificate Nickname".padEnd(61)}Trust Attributes`,
    `${"".padEnd(61)}SSL,S/MIME,JAR/XPI`,
    "",
    ...entries.map(({ nickname, trust }) => `${nickname.padEnd(61)}${trust}`),
    "",
  ].join("\n");

/**
 * NSS's certutil over in-memory databases keyed by directory, answering `-L`, `-L -n <nick> -a` and
 * `-A` like the real tool. Every other command goes to `fallback`. A run without a timeout dies.
 */
export const makeFakeCertutil = (
  databases: Readonly<Record<string, ReadonlyArray<NssEntry>>> = {},
  options: {
    readonly addError?: string;
    readonly fallback?: Context.Service.Shape<typeof ProcessRunner>;
  } = {},
): FakeCertutil => {
  const state = new Map(Object.entries(databases).map(([dir, entries]) => [dir, [...entries]]));
  const calls: Array<{ readonly cmd: string; readonly args: ReadonlyArray<string> }> = [];
  const opened: string[] = [];
  const moduleConfigs: string[] = [];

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
      if (options.addError !== undefined) return { exitCode: 255, stdout: "", stderr: options.addError };
      const pem = await readFile(args[args.indexOf("-i") + 1] ?? "", "utf8");
      entries.push({
        nickname: nickname ?? "",
        trust: args[args.indexOf("-t") + 1] ?? "",
        pem,
        trustRecord: env?.NSS_TRUST_TYPE === "NSS" ? "nss" : "pkcs11",
      });
      return { exitCode: 0, stdout: "", stderr: "" };
    }
    if (nickname === undefined) return { exitCode: 0, stdout: listing(entries), stderr: "" };
    const pems = entries.filter((entry) => entry.nickname === nickname).map(({ pem }) => pem);
    if (pems.length === 0) return { exitCode: 255, stdout: "", stderr: "certutil: Could not find cert" };
    return { exitCode: 0, stdout: pems.join("\n"), stderr: "" };
  };

  return {
    service: {
      run: (input) => {
        const tool = basename(input.cmd);
        if (tool !== "certutil" && !(process.platform === "win32" && tool === "certutil.cmd")) {
          return options.fallback?.run(input) ?? Effect.die(new Error(`unexpected run: ${input.cmd}`));
        }
        if (input.timeoutMs === undefined) return Effect.die(new Error("certutil ran without a timeout"));
        return Effect.promise(() => answer(input));
      },
      stream: () => Stream.die(new Error("unused")),
      streamWithExit: () => Stream.die(new Error("unused")),
    },
    calls: () => [...calls],
    opened: () => [...opened],
    moduleConfigs: () => [...moduleConfigs],
    entries: (dir) => state.get(dir),
  };
};
