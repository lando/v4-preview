import { JsonMergeError } from "@lando/managed-file/codecs";
import { TemplateConflictError } from "@lando/sdk/errors";
import { type ValidationIssuePath, formatValidationIssuePath } from "@lando/sdk/schema";
import { YamlReadError } from "@lando/sdk/yaml";

/** Who wrote the content a merge collides with: the project, or an earlier output of the same run. */
export type MergeOwner = "project" | "run";

const kindOf = (value: unknown): string => {
  if (value === null || value === undefined) return "an empty value";
  if (Array.isArray(value)) return "a list";
  switch (typeof value) {
    case "string":
      return "text";
    case "number":
      return "a number";
    case "boolean":
      return "true or false";
    default:
      return "a mapping";
  }
};

/**
 * Every way a merge can collide with what a file already holds. Messages name keys, kinds and line
 * numbers, never an existing value or line, because those can be secret.
 */
export const mergeConflicts = (path: string, owner: MergeOwner) => {
  const conflict = (reason: string, advice: { readonly project: string; readonly template: string }) =>
    new TemplateConflictError({
      path,
      message: `${owner === "run" ? "This template's own " : ""}${path} ${reason}`,
      remediation: owner === "run" ? `This is a mistake in the template. ${advice.template}` : advice.project,
    });
  const refuse = (reason: string, fix: string) =>
    conflict(reason, { template: fix, project: `${fix} Then rerun, or leave this template out.` });
  const unreadable = (format: string, line?: number) =>
    refuse(
      line === undefined
        ? `isn't ${format} that Lando can read.`
        : `isn't ${format} that Lando can read. The problem is on line ${line}.`,
      line === undefined ? "Fix the file." : `Fix line ${line}.`,
    );

  return {
    value: (at: ValidationIssuePath, current: unknown, incoming: unknown) => {
      const [has, needs] = [kindOf(current), kindOf(incoming)];
      const key = formatValidationIssuePath(at);
      if (at.length === 0)
        return refuse(`holds ${has}, but this template adds ${needs}.`, `Make the file hold ${needs}.`);
      return conflict(
        has === needs
          ? `already sets ${key} to a different value.`
          : `already sets ${key} to ${has}, but this template sets ${needs}.`,
        {
          project: `To take the template's value, remove ${key} and rerun. To keep yours, leave this template out, or rerun with different answers if they change this entry.`,
          template: `Make its files and merges agree on ${key}.`,
        },
      );
    },
    flowStyle: (at: ValidationIssuePath, line: number, empty: boolean) => {
      const key = at.length === 0 ? "the top level" : formatValidationIssuePath(at);
      return refuse(
        `writes ${key} on line ${line} in flow style ([...] or {...}), which Lando can't add to.`,
        empty
          ? `Remove ${at.length === 0 ? "the empty braces" : key} so Lando can write it.`
          : `Write ${key} in block style, one entry per line.`,
      );
    },
    shared: (at: ValidationIssuePath, line: number) => {
      const key = formatValidationIssuePath(at);
      return refuse(
        `sets ${key} through a YAML alias, merge key or tag on line ${line}, which Lando can't add to.`,
        `Write the entries of ${key} out in full.`,
      );
    },
    number: (line: number) =>
      refuse(
        `has a number on line ${line} that Lando can't keep exactly.`,
        "Quote the number if it can be text, or write it in a shorter form.",
      ),
    envLine: (line: number) =>
      refuse(
        `has something other than NAME=value, a comment or a blank on line ${line}, so Lando can't edit it safely.`,
        `Write line ${line} as NAME=value, on one line.`,
      ),
    block: () =>
      conflict("already has a different block from this template and instance.", {
        template: "Put all the text for this file in one merge.",
        project:
          "To keep your block and add another, pass a different --name. To take the template's version, delete the block and its marker lines, then rerun.",
      }),
    brokenBlock: (line: number) =>
      refuse(
        `has a missing, repeated or misplaced marker on line ${line} for this template's block.`,
        "Delete that block and its marker lines.",
      ),
    encoding: () => refuse("isn't UTF-8 text, so Lando can't add to it.", "Save the file as UTF-8."),
    unexpected: () =>
      refuse(
        "can't take this template's additions without changing what it already has.",
        "Add the entries by hand or simplify the file.",
      ),
    json: (cause: unknown) => {
      if (!(cause instanceof JsonMergeError)) return unreadable("JSON");
      const { problem } = cause;
      switch (problem.kind) {
        case "duplicate": {
          const key = formatValidationIssuePath(problem.path);
          return refuse(
            `sets ${key} more than once, again on line ${problem.line}.`,
            `Keep one ${key} entry.`,
          );
        }
        case "number":
          return refuse(
            `has a number on line ${problem.line} that Lando can't keep exactly.`,
            "Quote the number if it can be text, or write it in its shortest form.",
          );
        case "syntax":
          return unreadable("JSON", problem.line);
        default:
          return problem satisfies never;
      }
    },
    yaml: (cause: unknown) =>
      cause instanceof YamlReadError
        ? unreadable("YAML", "at" in cause.problem ? cause.problem.at.line : undefined)
        : undefined,
  };
};
