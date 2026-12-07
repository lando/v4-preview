import type { AppCommandCacheReadResult } from "@lando/engine/cache/command-index-writer";
import { taggedErrorJson } from "@lando/sdk/command-result";
import type { ToolingCommandUnavailableError } from "@lando/sdk/errors";
import { describeFailure } from "@lando/sdk/renderer";
import { TaggedErrorJson, type ValidationIssue } from "@lando/sdk/schema";
import { Schema } from "effect";

/** A typed failure from the automatic index rebuild; the original tagged error instance. */
export interface ToolingRebuildFailure {
  readonly _tag: string;
  readonly message: string;
  readonly remediation?: string | undefined;
}

export type CliAppCommandCacheReadResult =
  | AppCommandCacheReadResult
  | {
      readonly status: "rebuild-failed";
      readonly sourcePath: string;
      readonly error: ToolingRebuildFailure;
      /** The app policy the stale index recorded before the rebuild failed, which routing still applies. */
      readonly aliasPolicy?: Extract<AppCommandCacheReadResult, { readonly status: "stale" }>["aliasPolicy"];
    };

type CacheRecovery = {
  readonly reason: ToolingCommandUnavailableError["reason"];
  readonly remediation: string;
  readonly staleReason?: ToolingCommandUnavailableError["staleReason"];
  readonly sourcePath?: string;
};

type RebuildFailureSummary = {
  readonly _tag: string;
  readonly message: string;
  readonly issues?: readonly ValidationIssue[];
};

export type ToolingMetadataStatus =
  | { readonly status: "fresh" | "not-app" }
  | ({ readonly status: "unavailable" } & CacheRecovery)
  | {
      readonly status: "unavailable";
      readonly reason: "rebuild-failed";
      readonly sourcePath?: string;
      readonly remediation: string;
      readonly error: RebuildFailureSummary & { readonly failures?: readonly RebuildFailureSummary[] };
    };

export const toolingCacheRecovery = (
  receipt: Exclude<AppCommandCacheReadResult, { readonly status: "fresh" }>,
): CacheRecovery => {
  const source = receipt.sourcePath === undefined ? {} : { sourcePath: receipt.sourcePath };
  switch (receipt.status) {
    case "missing":
      return {
        ...source,
        reason: "missing-cache",
        remediation:
          "Run the command from the app directory on your host; Lando builds this app's command list automatically.",
      };
    case "stale":
      return {
        ...source,
        reason: "stale-cache",
        staleReason: receipt.staleReason,
        remediation: "The app changed while Lando was reading it. Retry the command.",
      };
    case "invalid":
      return {
        ...source,
        reason: "invalid-cache",
        remediation: "Retry the command; Lando rebuilds this app's command list automatically.",
      };
    default:
      return receipt satisfies never;
  }
};

const isTaggedErrorJson = (value: unknown): value is typeof TaggedErrorJson.Type =>
  Schema.is(TaggedErrorJson)(value);

const failureSummary = ({ _tag, message, issues }: typeof TaggedErrorJson.Type): RebuildFailureSummary => ({
  _tag,
  message,
  ...(issues === undefined ? {} : { issues }),
});

export const toolingMetadataStatus = (receipt: CliAppCommandCacheReadResult): ToolingMetadataStatus => {
  switch (receipt.status) {
    case "rebuild-failed": {
      const projected = taggedErrorJson(receipt.error);
      const failures = Array.isArray(projected.failures)
        ? projected.failures.flatMap((member) => (isTaggedErrorJson(member) ? [failureSummary(member)] : []))
        : [];
      return {
        status: "unavailable",
        reason: "rebuild-failed",
        sourcePath: receipt.sourcePath,
        remediation: receipt.error.remediation ?? "Fix the reported problem, then run the command again.",
        error: { ...failureSummary(projected), ...(failures.length === 0 ? {} : { failures }) },
      };
    }
    case "fresh":
      return { status: "fresh" };
    case "missing":
      if (receipt.sourcePath === undefined) return { status: "not-app" };
      return { status: "unavailable", ...toolingCacheRecovery(receipt) };
    case "stale":
    case "invalid":
      return { status: "unavailable", ...toolingCacheRecovery(receipt) };
    default:
      return receipt satisfies never;
  }
};

export const toolingMetadataNotice = (
  metadata: ToolingMetadataStatus,
  redact: (text: string) => string,
): readonly string[] => {
  if (metadata.status !== "unavailable") return [];
  if (metadata.reason === "rebuild-failed") {
    const { headline, ownIssueLines, failureLines } = describeFailure(
      { ...metadata.error, remediation: metadata.remediation },
      redact,
    );
    const issueLines = [...ownIssueLines, ...failureLines];
    const shown = issueLines.slice(0, 5);
    return [
      "",
      `This app's commands are unavailable: ${headline}`,
      ...shown.map((line) => `  ${line}`),
      ...(issueLines.length > shown.length ? [`  ...and ${issueLines.length - shown.length} more.`] : []),
      `  ↳ ${redact(metadata.remediation)}`,
    ];
  }
  return [
    "",
    `Tooling metadata unavailable (${metadata.reason}${metadata.staleReason === undefined ? "" : `: ${metadata.staleReason}`}): ${redact(metadata.remediation)}`,
  ];
};
