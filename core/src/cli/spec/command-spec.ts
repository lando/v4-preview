import { assertTopLevelAliasesClaimable } from "@lando/engine/operations/reserved-aliases";
import { assertMcpAllowlistSafe } from "@lando/mcp/allowlist";
import type { ProjectedFailure } from "@lando/sdk/command-result";
import type { CommandInputValidationError } from "@lando/sdk/errors";
import type { ExecutableCommandSpec } from "@lando/sdk/plugins";
import type { CommandCompletion, DeprecationNotice, StreamFrameSchema } from "@lando/sdk/schema";
import { Schema } from "effect";
import { assertHostProxyAllowlistSafe } from "../allowlists/host-proxy";
import { type BugReportContext, type RendererMode, formatBugReport } from "../bug-report";
import type { DeferredCommandPlan } from "../deferred-commands";
import type { RenderedResult } from "../diagnostic-report";
import type { RenderContext, StreamOutputFrame } from "../renderer-boundary";
import type { NdjsonReport } from "../renderer-machine-output";

export type LandoCommandNamespace = "app" | "apps" | "meta";
export type LandoHelpGroup = "common";

/**
 * Top-level alias rules.
 *
 *   - `false` (default): no top-level alias is registered.
 *   - `true`: register the canonical id with its namespace prefix stripped.
 *     `app:start` → `lando start`. `meta:plugin:add` → `lando plugin:add`.
 *   - `"name"`: register the given name as the top-level alias instead of
 *     the auto-derived name. Multi-segment values like `"plugin:add"` are
 *     accepted.
 *   - `{ name, deprecated }`: register an alias with its own deprecation notice.
 *   - `["a", { name, deprecated }]`: register multiple top-level aliases.
 */
export type LandoAliasSpec = string | { readonly name: string; readonly deprecated?: DeprecationNotice };
export type LandoTopLevelAlias = boolean | LandoAliasSpec | ReadonlyArray<LandoAliasSpec>;

const isAliasArray = (value: LandoTopLevelAlias): value is ReadonlyArray<LandoAliasSpec> =>
  Array.isArray(value);

export interface LandoCommandSpec<A = unknown, E = unknown, R = unknown>
  extends Omit<
    ExecutableCommandSpec<A, E, R, unknown>,
    "namespace" | "render" | "completion" | "streamingMode"
  > {
  readonly namespace: LandoCommandNamespace;
  readonly summary: string;
  readonly description?: string;
  readonly deprecated?: DeprecationNotice;
  /** True only for commands exposed as MCP tools by default; destructive surfaces must not set this. */
  readonly mcpAllowed?: boolean;
  /** True only for commands safe to forward from inside a container via the in-container `lando` shim. */
  readonly hostProxyAllowed?: boolean;
  /** Explicit online acquisition permits the Downloader to retry transient GET failures. */
  readonly onlineAcquisition?: true;
  readonly topLevelAlias?: LandoTopLevelAlias;
  readonly aliases?: ReadonlyArray<LandoAliasSpec>;
  readonly examples?: ReadonlyArray<string>;
  /** Optional USAGE tail after the typeable command name, e.g. `[SERVICE] -- [COMMAND...]`. */
  readonly usage?: string;
  readonly helpGroup?: LandoHelpGroup;
  readonly hidden?: boolean;
  readonly deferred?: DeferredCommandPlan;
  /**
   * Set `rendersTable: true` when this command's own `render` produces a table.
   * A command is only ever offered, and only ever accepts, a format it produces,
   * so `--format` cannot name a value the command would silently drop.
   * `ndjson` is never declared here: it is derived from `streaming`/`streamingMode` or `ndjsonReport`.
   */
  readonly rendersTable?: true;
  /**
   * Present only for commands that stream incremental output (logs/exec/build).
   * Declaring it also offers `--format=ndjson`, the same frames `json` emits.
   */
  readonly streaming?: StreamFrameSchema;
  /** A report command's own `--format=ndjson` frames; the boundary writes them. */
  readonly ndjsonReport?: NdjsonReport<A>;
  readonly streamingMode?: "live" | ((input: unknown) => "live" | undefined);
  readonly streamFrames?: {
    bivarianceHack(result: A): ReadonlyArray<StreamOutputFrame>;
  }["bivarianceHack"];
  /**
   * Core CLI render hook. Omitted from the SDK Effect union and redeclared
   * here so built-in call sites keep `RenderContext` and a plain return (no
   * Effect leakage): free text, or a `DiagnosticReport` for structured
   * diagnostics, which the boundary composes with its redactor.
   */
  readonly render?: {
    bivarianceHack(result: A, input?: unknown, ctx?: RenderContext): RenderedResult;
  }["bivarianceHack"];
  readonly completion?: {
    bivarianceHack(result: A, input: unknown): CommandCompletion;
  }["bivarianceHack"];
  readonly suppressDeprecationDiagnostics?: (input: unknown) => boolean;
  /**
   * The command runs the user's own process in the foreground, so a host SIGINT
   * that interrupted it was the user's deliberate Ctrl+C: human output prints
   * only a fresh line instead of the interruption report. Exit status, machine
   * output, events, warnings, and cleanup failures keep the ordinary report.
   */
  readonly quietInterruption?: true | ((input: unknown) => boolean);
  readonly validateInput?: (input: unknown) => CommandInputValidationError | undefined;
  /**
   * Declares that this command's own `render` produces a genuine product
   * document for one machine format, so the boundary must not replace it with
   * the result envelope. Success only: a failure is always an envelope, and so
   * is any run that passed `--jq` or `--json=<keys>`, because those controls
   * select inside the envelope and would otherwise be silently dropped.
   *
   * `reason` is the recorded justification for the exception. This is not a
   * capability list: it describes the representation of a format the command
   * already supports.
   */
  readonly documentOutput?: {
    readonly format: "yaml";
    readonly reason: string;
    readonly when?: (input: unknown) => boolean;
  };
}

export type {
  ExecutableCommandInput,
  ExecutableCommandNamespace,
  ExecutableCommandRenderContext,
  ExecutableCommandSpec,
  ExecutableCommandValue,
} from "@lando/sdk/plugins";

export const EmptyResultSchema = Schema.ObjectKeyword;

export class CommandRegistrationError extends Schema.TaggedError<CommandRegistrationError>()(
  "CommandRegistrationError",
  {
    message: Schema.String,
    commandId: Schema.optionalKey(Schema.String),
    remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
  },
) {}

export const validateCommandSpec = (spec: {
  readonly id: string;
  readonly resultSchema?: unknown;
  readonly mcpAllowed?: boolean;
  readonly hostProxyAllowed?: boolean;
  readonly topLevelAlias?: LandoTopLevelAlias;
  readonly aliases?: ReadonlyArray<LandoAliasSpec>;
  readonly helpGroup?: string;
}): void => {
  if (spec.resultSchema === undefined || spec.resultSchema === null) {
    throw new CommandRegistrationError({
      message: `Command ${spec.id} does not declare a resultSchema. Every command must declare the machine-readable shape of its result; use EmptyResultSchema for a command with no payload.`,
      commandId: spec.id,
      remediation: "Add a `resultSchema` to the command spec.",
    });
  }
  if (spec.helpGroup !== undefined && spec.helpGroup !== "common") {
    throw new CommandRegistrationError({
      message: `Command ${spec.id} declares unsupported helpGroup ${JSON.stringify(spec.helpGroup)}. Only "common" is allowed.`,
      commandId: spec.id,
      remediation: 'Set helpGroup to "common" or omit it.',
    });
  }
  assertMcpAllowlistSafe(spec);
  assertHostProxyAllowlistSafe(spec);
  assertTopLevelAliasesClaimable(
    spec.id,
    resolveTopLevelAliases({
      id: spec.id,
      ...(spec.topLevelAlias === undefined ? {} : { topLevelAlias: spec.topLevelAlias }),
      ...(spec.aliases === undefined ? {} : { aliases: spec.aliases }),
    }),
  );
};

export const isCanonicalLandoCommandId = (commandId: string): boolean => /^(app|apps|meta):/.test(commandId);

export const formatCommandError = (
  input: ProjectedFailure & {
    readonly commandId: string;
    readonly rendererMode: RendererMode;
  },
): string => {
  const context: BugReportContext = { commandId: input.commandId };
  return formatBugReport({
    error: input.error,
    additionalErrors: input.additionalErrors,
    context,
    rendererMode: input.rendererMode,
  });
};

export const extractSpecAbortSignal = (input: unknown): AbortSignal | undefined =>
  typeof input === "object" && input !== null && "signal" in input && input.signal instanceof AbortSignal
    ? input.signal
    : undefined;

export const resolveTopLevelAliases = (
  spec: Pick<LandoCommandSpec, "id" | "topLevelAlias" | "aliases">,
): ReadonlyArray<string> => {
  const explicit = (spec.aliases ?? []).map((alias) => (typeof alias === "string" ? alias : alias.name));
  const top = spec.topLevelAlias;

  if (top === false || top === undefined) {
    return explicit;
  }

  if (top === true) {
    const stripped = spec.id.replace(/^[^:]+:/, "");
    return Array.from(new Set([...explicit, stripped]));
  }

  if (typeof top === "string") {
    return Array.from(new Set([...explicit, top]));
  }

  if (!isAliasArray(top)) {
    return Array.from(new Set([...explicit, top.name]));
  }

  return Array.from(
    new Set([...explicit, ...top.map((alias) => (typeof alias === "string" ? alias : alias.name))]),
  );
};
