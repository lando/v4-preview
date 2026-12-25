import type { ValueType } from "@lando/engine/config-write/write-core";
import type { LogsAppResult } from "@lando/engine/operations/logs";
import { redactLineSequence } from "@lando/redaction/line-stream";
import { RedactionService } from "@lando/redaction/service";
import { CommandInputValidationError } from "@lando/sdk/errors";
import { Effect, Option } from "effect";
import { CliInvocation } from "../../runtime/invocation-context";
import type { ResultFormat } from "../spec/format-capabilities";
import {
  booleanFlag,
  commandResultFormat,
  serviceNamesFlag,
  specArgsOf,
  specFlagsOf,
  stringFlag,
} from "../spec/input-coercion";

export { extractSpecAbortSignal as logSignalFromInput } from "../spec/command-spec";

export const configWriteOptionsFromInput = <F extends ResultFormat>(
  input: unknown,
  options: { readonly formats: ReadonlyArray<F>; readonly defaultFormat?: F },
) => {
  const args = specArgsOf(input);
  const flags = specFlagsOf(input);
  const subcommand = stringFlag(args, "subcommand");
  const key = stringFlag(args, "key");
  const value = stringFlag(args, "value");
  const type = ["string", "number", "boolean", "json", "yaml"].find(
    (candidate): candidate is ValueType => candidate === flags.type,
  );
  const selected = commandResultFormat(input);
  const format = options.formats.find((candidate) => candidate === selected) ?? options.defaultFormat;
  const path = stringFlag(flags, "path");
  const valueFile = stringFlag(flags, "value-file");
  const editor = stringFlag(flags, "editor");
  return {
    ...(subcommand === undefined || subcommand.length === 0 ? {} : { subcommand }),
    ...(key === undefined ? {} : { key }),
    ...(value === undefined ? {} : { value }),
    ...(type === undefined ? {} : { type }),
    ...(format === undefined ? {} : { format }),
    ...(path === undefined ? {} : { path }),
    ...(valueFile === undefined ? {} : { valueFile }),
    ...(editor === undefined ? {} : { editor }),
    ...(booleanFlag(flags, "dry-run") ? { dryRun: true } : {}),
  };
};

export const logOptionsFromInput = (input: unknown) => {
  const flags = specFlagsOf(input);
  const services = serviceNamesFlag(flags);
  const since = stringFlag(flags, "since");
  return {
    ...(services.length === 0 ? {} : { services }),
    ...(typeof flags.tail === "number" ? { tail: flags.tail } : {}),
    ...(since === undefined ? {} : { since }),
  };
};

export const logFollowFromInput = (input: unknown): boolean => booleanFlag(specFlagsOf(input), "follow");

/** `--timestamps` changes text output only; machine output keeps its shape. */
export const logTimestampsFromInput = (input: unknown): boolean =>
  booleanFlag(specFlagsOf(input), "timestamps");

export const logBuildFromInput = (input: unknown): boolean => booleanFlag(specFlagsOf(input), "build");

/**
 * `--build` prints recorded build output, so live/stream-selecting flags cannot apply, and its
 * lines carry no timestamps to show.
 */
export const logBuildConflictFromInput = (input: unknown): CommandInputValidationError | undefined => {
  if (!logBuildFromInput(input)) return undefined;
  const flags = specFlagsOf(input);
  const conflicts = [
    ...(flags.follow === true ? ["follow"] : []),
    // Presence, not a non-empty value: `--since=` and `--source=` are supplied flags too.
    ...(flags.since !== undefined ? ["since"] : []),
    ...(flags.source !== undefined ? ["source"] : []),
    ...(flags.timestamps === true ? ["timestamps"] : []),
  ];
  const flag = conflicts[0];
  if (flag === undefined) return undefined;
  return new CommandInputValidationError({
    message: `logs: --build cannot be combined with --${flag}.`,
    target: "app:logs",
    field: flag,
    kind: "flag",
    reason: "conflict",
    remediation: `Remove --${flag} when using --build.`,
  });
};

export const logLinesToStreamFrames = (result: Pick<LogsAppResult, "lines">) =>
  (result.lines ?? []).map((line) => ({
    _tag: line.stream,
    service: line.service,
    chunk: `${line.line}\n`,
    ...(line.source === undefined ? {} : { source: line.source }),
  }));

/**
 * Collected log lines hold one string per line; redact each output stream as one line sequence
 * so secrets spanning lines stay masked across text, TTY, JSON, YAML, and MCP results.
 */
export const redactLogLineStreams = Effect.fnUntraced(function* (result: LogsAppResult) {
  const lines = result.lines;
  const redaction = yield* Effect.serviceOption(RedactionService);
  if (lines === undefined || lines.length === 0 || Option.isNone(redaction)) return result;
  const scopeOptions = { sourceEnv: (yield* CliInvocation).env };
  const scope = {
    redactor: yield* redaction.value.forProfile("secrets", scopeOptions),
    payloadValues: yield* redaction.value.payloadValues(scopeOptions),
  };
  const streams = new Map<string, number[]>();
  lines.forEach((line, index) => {
    const key = JSON.stringify([line.service, line.stream, line.source]);
    const positions = streams.get(key);
    if (positions === undefined) streams.set(key, [index]);
    else positions.push(index);
  });
  const safe: Array<string | undefined> = [];
  for (const positions of streams.values()) {
    const redacted = redactLineSequence(
      scope,
      positions.map((position) => lines[position]?.line ?? ""),
    );
    positions.forEach((position, index) => {
      safe[position] = redacted[index];
    });
  }
  return {
    ...result,
    lines: lines.flatMap((line, index) => {
      const text = safe[index];
      return text === undefined ? [] : [{ ...line, line: text }];
    }),
  };
});
