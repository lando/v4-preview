import type { LogsAppResult } from "@lando/engine/operations/logs";
import { redactLineSequence } from "@lando/redaction/line-stream";
import { RedactionService } from "@lando/redaction/service";
import { CommandInputValidationError } from "@lando/sdk/errors";
import { Effect, Option } from "effect";
import { CliInvocation } from "../../runtime/invocation-context";
import { CONFIG_VALUE_TYPES, CONFIG_VERB_INPUTS, builtInMeta } from "../built-in-command-meta";
import { resolveConfigSetValue } from "../commands/config-value-file";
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
  const type = CONFIG_VALUE_TYPES.find((candidate) => candidate === flags.type);
  const selected = commandResultFormat(input);
  const format = options.formats.find((candidate) => candidate === selected) ?? options.defaultFormat;
  const path = stringFlag(flags, "path");
  const editor = stringFlag(flags, "editor");
  return {
    ...(subcommand === undefined || subcommand.length === 0 ? {} : { subcommand }),
    ...(key === undefined ? {} : { key }),
    ...(value === undefined ? {} : { value }),
    ...(type === undefined ? {} : { type }),
    ...(format === undefined ? {} : { format }),
    ...(path === undefined ? {} : { path }),
    ...(editor === undefined ? {} : { editor }),
    ...(booleanFlag(flags, "dry-run") ? { dryRun: true } : {}),
  };
};

export const resolveConfigWriteOptions = <
  T extends {
    readonly subcommand?: string | undefined;
    readonly key?: string | undefined;
    readonly path?: string | undefined;
    readonly value?: string | undefined;
  },
>(
  input: unknown,
  options: T,
  target: { readonly command: string; readonly label: string },
) => {
  const flags = specFlagsOf(input);
  return resolveConfigSetValue(options, {
    ...target,
    valueFile: stringFlag(flags, "value-file"),
    fromFile: stringFlag(flags, "from-file"),
    type: stringFlag(flags, "type"),
    subcommand: options.subcommand ?? "view",
    key: options.key,
    path: options.path,
  });
};

export const configSelectorConflict = (
  target: string,
  { key, path }: { readonly key?: unknown; readonly path?: unknown },
): CommandInputValidationError | undefined =>
  key === undefined || path === undefined
    ? undefined
    : new CommandInputValidationError({
        target,
        kind: "flag",
        field: "path",
        reason: "conflict",
        message: "The key was supplied twice.",
        remediation: "Pass the key either as an argument or with --path.",
      });

export const validateConfigInput = (
  target: keyof typeof CONFIG_VERB_INPUTS,
  input: unknown,
): CommandInputValidationError | undefined => {
  const args = specArgsOf(input);
  const flags = specFlagsOf(input);
  const subcommand = stringFlag(args, "subcommand") ?? "view";
  const verb = CONFIG_VERB_INPUTS[target][subcommand];
  for (const field of ["key", "value"]) {
    if (args[field] === undefined || verb?.args?.[field] !== undefined) continue;
    return new CommandInputValidationError({
      target,
      kind: "arg",
      field,
      reason: "unexpected",
      message: `The ${subcommand} subcommand does not take a ${field} argument.`,
      remediation: `Remove the extra ${field} argument.`,
    });
  }

  const conflict = (field: string, message: string, remediation: string) =>
    new CommandInputValidationError({
      target,
      kind: "flag",
      field,
      reason: "conflict",
      message,
      remediation,
    });
  // Inspect command-owned flags only. The dispatcher also supplies format and json.
  for (const field of Object.keys(builtInMeta(target).flags ?? {})) {
    if (flags[field] === undefined || verb?.flags?.[field] !== undefined) continue;
    const supported = Object.entries(CONFIG_VERB_INPUTS[target])
      .filter(([, input]) => input.flags?.[field] !== undefined)
      .map(([name]) => (name === "telemetry" ? "telemetry off" : name));
    return new CommandInputValidationError({
      target,
      kind: "flag",
      field,
      reason: field === "value-file" || field === "from-file" ? "unsupported" : "conflict",
      message: `The ${subcommand} subcommand does not take --${field}.`,
      remediation: `Remove --${field}. It applies only to: ${supported.join(", ")}.`,
    });
  }
  const selectorConflict = configSelectorConflict(target, { key: args.key, path: flags.path });
  if (selectorConflict !== undefined) return selectorConflict;
  if (flags.summary !== undefined && flags.path !== undefined)
    return conflict("summary", "--summary requires a full view.", "Remove --summary or --path.");
  if (subcommand === "telemetry" && args.key !== "off" && flags["dry-run"] !== undefined)
    return conflict(
      "dry-run",
      "Only telemetry off changes the config.",
      "Remove --dry-run to check telemetry status.",
    );
  return undefined;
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
  const scopeOptions = { hostEnv: (yield* CliInvocation).env };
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
