import { isWellFormedUtf16 } from "../yaml/scalar-codec.ts";

// ==== Settings values =========================================================
// A flat settings map: one key per directive, each a scalar or a list of scalars.

export type SettingsScalar = string | number | boolean;
export type SettingsValue = SettingsScalar | ReadonlyArray<SettingsScalar>;
export type SettingsEntries = Readonly<Record<string, SettingsValue>>;

/** Stable cause ids for a settings issue. */
export type SettingsIssueReason =
  | "settings.key"
  | "settings.value"
  | "settings.unrepresentable"
  | "settings.not-repeatable";

export interface SettingsIssue {
  /** Authored path inside the settings map: `[key]`, or `[key, index]` for a list element. */
  readonly path: ReadonlyArray<string | number>;
  readonly reason: SettingsIssueReason;
  readonly message: string;
  readonly suggestion?: string;
}

export type SettingsProblem = Omit<SettingsIssue, "path">;

/** How a dialect writes one scalar: its exact text, or why it cannot. */
export type SettingsValueText =
  | { readonly _tag: "Text"; readonly text: string }
  | { readonly _tag: "Problem"; readonly problem: SettingsProblem };

/**
 * A flat `key <assignment> value` file format. The dialect decides spelling and
 * quoting; `renderSettings` owns ordering, list expansion, and line safety.
 */
export interface SettingsDialect {
  readonly id: string;
  /** Prefix that starts a comment line, without the trailing space. */
  readonly commentPrefix: string;
  /** Why the target program cannot read `key` as a directive name, or `undefined`. */
  keyProblem(key: string): SettingsProblem | undefined;
  /** Whether a list renders as one line per element under the same key. */
  repeatable(key: string): boolean;
  value(key: string, value: SettingsScalar): SettingsValueText;
  /** One assignment line from an accepted key and value text. */
  line(key: string, valueText: string): string;
}

export interface SettingsDocument {
  /** Constant comment text placed first; never app, service, or time specific. */
  readonly header: string;
  readonly entries: SettingsEntries;
}

export type SettingsRendering =
  | { readonly _tag: "Rendered"; readonly text: string }
  | { readonly _tag: "Invalid"; readonly issues: readonly [SettingsIssue, ...SettingsIssue[]] };

// C0 controls (including CR and LF), DEL, and C1 controls end or corrupt a line.
const hasControlCharacter = (text: string): boolean => {
  for (let index = 0; index < text.length; index++) {
    const unit = text.charCodeAt(index);
    if (unit <= 0x1f || (unit >= 0x7f && unit <= 0x9f)) return true;
  }
  return false;
};

/** Why text cannot appear inside one line of a settings file, or `undefined`. */
const lineTextProblem = (text: string, what: "key" | "value"): SettingsProblem | undefined => {
  if (hasControlCharacter(text))
    return {
      reason: "settings.unrepresentable",
      message: `This ${what} contains a newline or another control character, which would split or corrupt the settings file.`,
      suggestion: `Remove control characters from the ${what}.`,
    };
  if (!isWellFormedUtf16(text))
    return {
      reason: "settings.unrepresentable",
      message: `This ${what} contains an unpaired UTF-16 surrogate, which UTF-8 cannot encode.`,
    };
  return undefined;
};

const issueAt = (path: ReadonlyArray<string | number>, problem: SettingsProblem): SettingsIssue => ({
  path,
  ...problem,
});

const scalarLine = (
  dialect: SettingsDialect,
  key: string,
  value: SettingsScalar,
  path: ReadonlyArray<string | number>,
): { readonly line: string } | { readonly issue: SettingsIssue } => {
  const textProblem = typeof value === "string" ? lineTextProblem(value, "value") : undefined;
  if (textProblem !== undefined) return { issue: issueAt(path, textProblem) };
  const rendered = dialect.value(key, value);
  switch (rendered._tag) {
    case "Problem":
      return { issue: issueAt(path, rendered.problem) };
    case "Text": {
      const line = dialect.line(key, rendered.text);
      // A dialect bug must never turn one entry into two lines.
      const lineProblem = lineTextProblem(line, "value");
      return lineProblem === undefined ? { line } : { issue: issueAt(path, lineProblem) };
    }
    default:
      return rendered satisfies never;
  }
};

/**
 * Validate and render a flat settings map in one pass, so a check that accepts
 * a map and the file written from it cannot disagree.
 *
 * Keys are emitted in UTF-16 code-unit order and list elements in authored
 * order, one line each; the same document always yields the same bytes. Every
 * problem is returned, with its authored path, instead of stopping at the first.
 */
export const renderSettings = (dialect: SettingsDialect, document: SettingsDocument): SettingsRendering => {
  const issues: SettingsIssue[] = [];
  const headerLines = document.header.split("\n");
  for (const text of headerLines) {
    const problem = lineTextProblem(text, "value");
    if (problem !== undefined)
      issues.push(issueAt([], { ...problem, message: `Header: ${problem.message}` }));
  }
  const lines = headerLines.map((text) =>
    text === "" ? dialect.commentPrefix : `${dialect.commentPrefix} ${text}`,
  );
  for (const key of Object.keys(document.entries).sort()) {
    const value = document.entries[key];
    if (value === undefined) continue;
    const keyProblem = lineTextProblem(key, "key") ?? dialect.keyProblem(key);
    if (keyProblem !== undefined) {
      issues.push(issueAt([key], keyProblem));
      continue;
    }
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
      const rendered = scalarLine(dialect, key, value, [key]);
      if ("issue" in rendered) issues.push(rendered.issue);
      else lines.push(rendered.line);
      continue;
    }
    if (!dialect.repeatable(key)) {
      issues.push(
        issueAt([key], {
          reason: "settings.not-repeatable",
          message: `${key} takes one value; the target program keeps only the last of repeated lines.`,
          suggestion: `Set ${key} to a single value instead of a list.`,
        }),
      );
      continue;
    }
    if (value.length === 0) {
      issues.push(
        issueAt([key], {
          reason: "settings.value",
          message: `${key} is an empty list.`,
          suggestion: `List at least one value, or remove ${key}.`,
        }),
      );
      continue;
    }
    value.forEach((element, index) => {
      const rendered = scalarLine(dialect, key, element, [key, index]);
      if ("issue" in rendered) issues.push(rendered.issue);
      else lines.push(rendered.line);
    });
  }
  const [first, ...rest] = issues;
  if (first !== undefined) return { _tag: "Invalid", issues: [first, ...rest] };
  return { _tag: "Rendered", text: `${lines.join("\n")}\n` };
};
