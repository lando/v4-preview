import { createStandaloneRedactor } from "@lando/redaction/service";
import { type UiDiffEntry, type UiKvItem, uiCallout, uiVerdict } from "@lando/sdk/ui";
import { Schema } from "effect";
import type { RedactComponent, ResultDocument } from "../diagnostic-report";
import {
  type RenderContext,
  type UiDocumentResult,
  renderDocumentOrText,
  uiDocumentResult,
} from "../renderer-boundary";
import { configRedactionTokens, maskNamedValue } from "./config-redaction";
import { renderConfigPresentation, resultValue } from "./config-text";

const displayValue = (value: unknown): string => {
  const kind =
    value === null
      ? "null"
      : Array.isArray(value)
        ? "list"
        : typeof value === "object"
          ? "map"
          : typeof value === "string"
            ? "text"
            : typeof value;
  const text = JSON.stringify(value) ?? String(value);
  const escaped = Array.from(text, (char) => {
    const code = char.charCodeAt(0);
    return code <= 31 || (code >= 127 && code <= 159) || code === 0x2028 || code === 0x2029
      ? `\\u${code.toString(16).padStart(4, "0")}`
      : char;
  }).join("");
  return `${escaped.length > 160 ? `${escaped.slice(0, 157)}...` : escaped} (${kind})`;
};

export interface ConfigWriteRenderInput {
  readonly file: string;
  readonly subcommand?: string | undefined;
  readonly key?: string | undefined;
  readonly value?: unknown;
  readonly changed?: boolean | undefined;
  readonly affectedPaths?: readonly string[] | undefined;
  readonly dryRun?: boolean | undefined;
  readonly merged?: boolean | undefined;
  readonly editSavedLabel: string;
}

const writeFacts = (input: ConfigWriteRenderInput) => {
  const { file, key } = input;
  const dryRun = input.dryRun === true;
  const paths = input.affectedPaths ?? [];
  const additionalPaths = paths.filter((path) => path !== key);
  const pathSummary =
    paths.length > 1
      ? `\n${paths.includes(key ?? "") ? "Also changes" : "Changed paths:"} ${additionalPaths.join(", ")}.`
      : "";
  const extraPathKv: UiKvItem[] =
    paths.length > 1
      ? [
          {
            label: paths.includes(key ?? "") ? "Also changes" : "Changed paths",
            value: additionalPaths.join(", "),
          },
        ]
      : [];
  const dryRunCallout = dryRun
    ? uiCallout("Dry run — no changes were written.", { tone: "warn", title: "Preview" })
    : undefined;
  return { file, key, dryRun, additionalPaths, pathSummary, extraPathKv, dryRunCallout };
};

const composeSetResult = (input: ConfigWriteRenderInput): UiDocumentResult => {
  const { file, key, dryRun, additionalPaths, pathSummary, dryRunCallout } = writeFacts(input);
  const value = displayValue(input.value);
  const noChange = input.changed === false;
  const diff: UiDiffEntry[] =
    key === undefined
      ? []
      : [
          { kind: noChange ? "unchanged" : "change", path: key, after: value },
          ...additionalPaths.map((path) => ({ kind: "change" as const, path })),
        ];
  return uiDocumentResult(
    uiVerdict({
      title: noChange ? "Config unchanged" : dryRun ? "Config set (dry run)" : "Config updated",
      tone: noChange ? "info" : "ok",
      ...(!dryRun ? { variant: "compact" as const } : {}),
      ...(dryRunCallout !== undefined && !noChange ? { callout: dryRunCallout } : {}),
      diff,
      kv: [{ label: "File", value: file }],
    }),
    () => {
      if (noChange) return `${file}: ${key} is already set to ${value} (no change).`;
      return (
        (dryRun ? `${file}: would set ${key} = ${value} (dry run).` : `${file}: set ${key} = ${value}.`) +
        pathSummary
      );
    },
  );
};

/**
 * A plain no-op (`changed: false`) ends with `(no change)` whether or not it was a dry run, since nothing would
 * be written either way, and never claims validity: a repair-tolerant write can leave pre-existing issues
 * elsewhere in the file.
 */
const composeConfigWriteResult = (input: ConfigWriteRenderInput): UiDocumentResult | undefined => {
  const { file, key, dryRun, additionalPaths, pathSummary, extraPathKv, dryRunCallout } = writeFacts(input);
  switch (input.subcommand) {
    case "unset": {
      const noChange = input.changed !== true;
      const diff: UiDiffEntry[] =
        key === undefined
          ? []
          : [
              { kind: noChange ? "unchanged" : "remove", path: key },
              ...additionalPaths.map((path) => ({ kind: "change" as const, path })),
            ];
      return uiDocumentResult(
        uiVerdict({
          title: noChange ? "Config unchanged" : dryRun ? "Config unset (dry run)" : "Config updated",
          tone: noChange ? "info" : "ok",
          ...(!dryRun ? { variant: "compact" as const } : {}),
          ...(noChange ? { subtitle: "not present" } : {}),
          ...(dryRunCallout !== undefined && !noChange ? { callout: dryRunCallout } : {}),
          diff,
          kv: [{ label: "File", value: file }, ...(diff.length === 0 ? extraPathKv : [])],
        }),
        () => {
          if (noChange) return `${file}: ${key} was not present (no change).`;
          return (dryRun ? `${file}: would unset ${key} (dry run).` : `${file}: unset ${key}.`) + pathSummary;
        },
      );
    }
    case "edit": {
      const noChange = input.changed === false;
      return uiDocumentResult(
        uiVerdict({
          title: noChange ? "No edits made" : dryRun ? "Config edit (dry run)" : "Config saved",
          tone: noChange ? "info" : "ok",
          ...(!dryRun ? { variant: "compact" as const } : {}),
          ...(dryRunCallout !== undefined && !noChange ? { callout: dryRunCallout } : {}),
          kv: [
            { label: "File", value: file },
            { label: "Document", value: input.editSavedLabel },
          ],
          ...(input.merged === true
            ? {
                notes: [
                  `${dryRun ? "Would merge" : "Merged"} your edits with changes made to ${file} while the editor was open.`,
                ],
              }
            : {}),
        }),
        () => {
          const saved = noChange
            ? `${file}: no edits made to ${input.editSavedLabel} (no change).`
            : dryRun
              ? `${file}: would save edited ${input.editSavedLabel} (dry run).`
              : `${file}: saved edited ${input.editSavedLabel}.`;
          if (input.merged !== true) return saved;
          return `${dryRun ? "Would merge" : "Merged"} your edits with changes made to ${file} while the editor was open.\n${saved}`;
        },
      );
    }
    case "validate":
      return uiDocumentResult(
        uiVerdict({
          title: "Config valid",
          tone: "ok",
          variant: "compact",
          subtitle: file,
        }),
        () => `${file}: valid.`,
      );
    default:
      return undefined;
  }
};

/** `set` prints the value the boundary masked, so nothing rescans the JSON text it becomes. */
export const presentConfigWriteResult = (
  input: ConfigWriteRenderInput,
): UiDocumentResult | ResultDocument | undefined => {
  if (input.subcommand !== "set") return composeConfigWriteResult(input);
  const redactor = createStandaloneRedactor("secrets", { redactionTokens: configRedactionTokens(input) });
  const compose = (result: unknown, redact: RedactComponent) => {
    const value = redactor.redactValue(resultValue(result));
    return composeSetResult({
      ...input,
      file: redact(input.file),
      key: input.key === undefined ? undefined : redact(input.key),
      affectedPaths: input.affectedPaths?.map(redact),
      value: input.key === undefined ? value : maskNamedValue(input.key, value),
    });
  };
  return {
    _tag: "ResultDocument",
    serialize: (result, redact) => renderDocumentOrText(compose(result, redact)),
    doc: (result, redact) => compose(result, redact).doc,
  };
};

export const renderConfigWriteResult = (
  input: ConfigWriteRenderInput,
  ctx?: RenderContext,
): string | undefined => {
  const presented = presentConfigWriteResult(input);
  return presented === undefined
    ? undefined
    : renderConfigPresentation(presented, Schema.Unknown, { value: input.value }, ctx);
};
