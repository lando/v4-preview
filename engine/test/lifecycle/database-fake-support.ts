import type { RuntimeProviderShape } from "@lando/sdk/services";
import { Stream } from "effect";

export type ClientReply = { readonly stdout?: string; readonly stderr?: string; readonly exitCode?: number };

type ExecOptions = Parameters<RuntimeProviderShape["execStream"]>[1];

export const readStdin = async (options: ExecOptions): Promise<string> => {
  let input = options.stdin ?? "";
  const decoder = new TextDecoder();
  for await (const chunk of options.stdinStream ?? []) input += decoder.decode(chunk, { stream: true });
  return input + decoder.decode();
};

export const replyStream = (reply: ClientReply) => {
  const encoder = new TextEncoder();
  return Stream.make(
    ...(reply.stdout ? [{ kind: "stdout" as const, chunk: encoder.encode(reply.stdout) }] : []),
    ...(reply.stderr ? [{ kind: "stderr" as const, chunk: encoder.encode(reply.stderr) }] : []),
    { exitCode: reply.exitCode ?? 0 },
  );
};

/** A cold server has no Lando-owned administrator, so the matched probe never matches. */
export const coldShellProbe = (
  sessions: string[],
  argv: readonly string[],
  listener: ClientReply,
): ClientReply => {
  const matchedProbe = argv.join("\n").includes("lando-matched");
  sessions.push(matchedProbe ? "matched-probe" : "listener");
  return matchedProbe ? { exitCode: 1 } : listener;
};

export const unquote = (literal: string) => literal.replaceAll("''", "'");

/** Splits a script into whitespace-normalized statements at semicolons outside single quotes. */
export const sqlStatements = (script: string): string[] => {
  const statements: string[] = [];
  let current = "";
  let quoted = false;
  for (const character of script) {
    if (character === "'") quoted = !quoted;
    if (!quoted && character === ";") {
      statements.push(current.replace(/\s+/gu, " ").trim());
      current = "";
    } else current += character;
  }
  statements.push(current.replace(/\s+/gu, " ").trim());
  return statements.filter((statement) => statement.length > 0 && statement !== "GO");
};
