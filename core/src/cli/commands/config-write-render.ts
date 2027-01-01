import {
  type AppConfigResult,
  AppConfigSetEffective,
  AppConfigUnsetEffective,
} from "@lando/engine/operations/app-config-result";
import { isPlainRecord } from "@lando/sdk/landofile";
import { escapeDiagnosticText } from "@lando/sdk/renderer";
import { REDACTED } from "@lando/sdk/secrets";
import { type UiDiffEntry, type UiKvItem, uiCallout, uiVerdict } from "@lando/sdk/ui";
import { Schema } from "effect";
import type { ResultDocument } from "../diagnostic-report";
import { type UiDocumentResult, uiDocumentResult } from "../renderer-boundary";
import { resultPanel, resultValue } from "./config-text";

const displayValue = (value: unknown): string => {
  if (value === REDACTED) return REDACTED;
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

const isEffective = Schema.is(Schema.Union([AppConfigSetEffective, AppConfigUnsetEffective]));

const effectiveNote = (result: unknown, preview: boolean): string | undefined => {
  if (!isPlainRecord(result) || result.effective === undefined || !isEffective(result.effective))
    return undefined;
  const { effective } = result;
  const verb = preview ? "would be" : "is";
  if (effective.kind === "absent") return `This key ${verb} absent from the resolved Landofile.`;
  const source = `${escapeDiagnosticText(effective.file)} (${effective.layer} layer)`;
  switch (effective.kind) {
    case "shadowed":
      return `${source} ${preview ? "would override" : "overrides"} this setting.`;
    case "reset":
      return `${source} ${preview ? "would reset" : "resets"} this key.`;
    case "inherited":
      return `This key ${verb} inherited from ${source}.`;
    case "still-present":
      return `${source} ${preview ? "would still set" : "still sets"} this key.`;
  }
};

const composeKeyResult = (input: ConfigWriteRenderInput, result: unknown): UiDocumentResult => {
  const { file, key, dryRun, additionalPaths, pathSummary, extraPathKv, dryRunCallout } = writeFacts(input);
  const unset = input.subcommand === "unset";
  const noChange = unset ? input.changed !== true : input.changed === false;
  const value = unset ? undefined : displayValue(resultValue(result));
  const note = effectiveNote(result, dryRun);
  const diff: UiDiffEntry[] =
    key === undefined
      ? []
      : [
          {
            kind: noChange ? "unchanged" : unset ? "remove" : "change",
            path: key,
            ...(value === undefined ? {} : { after: value }),
          },
          ...additionalPaths.map((path) => ({ kind: "change" as const, path })),
        ];
  return uiDocumentResult(
    uiVerdict({
      title: noChange
        ? "Config unchanged"
        : dryRun
          ? `Config ${input.subcommand} (dry run)`
          : "Config updated",
      tone: noChange ? "info" : "ok",
      ...(!dryRun ? { variant: "compact" as const } : {}),
      ...(unset && noChange ? { subtitle: "not present" } : {}),
      ...(dryRunCallout !== undefined && !noChange ? { callout: dryRunCallout } : {}),
      diff,
      kv: [{ label: "File", value: file }, ...(unset && diff.length === 0 ? extraPathKv : [])],
      notes: note ? [note] : [],
    }),
    () => {
      const unchanged = unset ? "was not present" : `is already set to ${value}`;
      const action = unset ? `unset ${key}` : `set ${key} = ${value}`;
      const summary = noChange
        ? `${file}: ${key} ${unchanged} (no change).`
        : `${file}: ${dryRun ? `would ${action} (dry run)` : action}.${pathSummary}`;
      return note ? `${summary}\n${note}` : summary;
    },
  );
};

export const presentConfigBatch = (input: Extract<AppConfigResult, { subcommand: "set" }>) =>
  resultPanel((_result, redact) => {
    const file = redact(input.filePath);
    const entries = input.affectedPaths.map(redact);
    const { changed, dryRun } = input;
    return uiDocumentResult(
      uiVerdict({
        title: !changed ? "Config unchanged" : dryRun ? "Config preview (dry run)" : "Config updated",
        tone: changed ? "ok" : "info",
        kv: [{ label: "File", value: file }],
        diff: entries.map((path) => ({ kind: "change" as const, path })),
      }),
      () =>
        !changed
          ? `${file}: no changes.`
          : `${file}: ${dryRun ? "would change" : "changed"} ${entries.join(", ")}${dryRun ? " (dry run)" : ""}.`,
    );
  });

/** The value and any effective source come from the same masked result as JSON. */
export const presentConfigWriteResult = (
  input: ConfigWriteRenderInput,
): UiDocumentResult | ResultDocument | undefined => {
  const { file } = input;
  switch (input.subcommand) {
    case "set":
    case "unset":
      return resultPanel((result, redact) =>
        composeKeyResult(
          {
            ...input,
            file: redact(file),
            key: input.key === undefined ? undefined : redact(input.key),
            affectedPaths: input.affectedPaths?.map(redact),
          },
          result,
        ),
      );
    case "edit": {
      const { dryRun, dryRunCallout } = writeFacts(input);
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
