/**
 * A Lando 3 option's `interactive` inquirer question as a Lando 4 flag `prompt`.
 *
 * Lando 4 takes the control from the flag itself, so the question type moves
 * onto the declaration: `confirm` makes the flag boolean, a list supplies its
 * choices, `password` marks it sensitive, and the question's default becomes
 * the flag default. Lando 3 asked only while the option had no value, so an
 * option with a default never asked and gets no prompt.
 */
import { isSecretInputName } from "@lando/sdk/secrets";
import type { ClaimReporter } from "./claims.ts";
import type { Lando3Path } from "./contract.ts";
import { hasPlainObjectPrototype } from "./lowering-contract.ts";
import { type Report, lowerText } from "./lowering-report.ts";

type QuestionKind = "text" | "confirm" | "list" | "secret";

export interface LoweredQuestion {
  readonly kind: QuestionKind;
  readonly interactive: Readonly<Record<string, unknown>>;
  /** Lando 3 asked in ascending weight, in declaration order among equal weights; 0 when unset. */
  readonly weight: number;
}

const QUESTION_KINDS: Readonly<Record<string, QuestionKind>> = {
  input: "text",
  number: "text",
  editor: "text",
  confirm: "confirm",
  list: "list",
  rawlist: "list",
  expand: "list",
  password: "secret",
};

const HANDLED_KEYS: ReadonlySet<string> = new Set(["type", "message", "default", "choices", "weight"]);

export const isScalar = (value: unknown): value is string | number | boolean =>
  typeof value === "string" || typeof value === "number" || typeof value === "boolean";

/** Inquirer choices are plain values or `{name, value}` entries; Lando 4 lists the values. */
const readChoices = (
  value: unknown,
): { readonly values: ReadonlyArray<string>; readonly named: boolean } | undefined => {
  if (!Array.isArray(value) || value.length === 0) return undefined;
  const values: string[] = [];
  let named = false;
  for (const choice of value) {
    const entry = hasPlainObjectPrototype(choice) && Object.hasOwn(choice, "value") ? choice : undefined;
    const picked: unknown = entry === undefined ? choice : entry.value;
    if (!isScalar(picked)) return undefined;
    named ||= entry !== undefined && Object.hasOwn(entry, "name") && entry.name !== picked;
    values.push(String(picked));
  }
  return { values, named };
};

const sameValues = (left: ReadonlyArray<string>, right: unknown): boolean =>
  Array.isArray(right) && left.length === right.length && left.every((value) => right.includes(value));

/**
 * Decides whether an option's `interactive` asks a question Lando 4 can ask, before the flag is
 * built: a `confirm` question makes the flag boolean. Reports every reason it does not.
 */
export const readQuestion = (
  name: string,
  spec: Readonly<Record<string, unknown>>,
  flagPath: Lando3Path,
  { cursor, report }: ClaimReporter,
): LoweredQuestion | undefined => {
  if (!Object.hasOwn(spec, "interactive")) return undefined;
  const path = [...flagPath, "interactive"];
  const interactive = spec.interactive;
  if (!hasPlainObjectPrototype(interactive) || Object.keys(interactive).length === 0) {
    report(
      "dropped",
      path,
      "Lando 3 asked a question only when interactive is a mapping with question fields.",
      "Remove it, or add prompt.message to the flag in the generated Landofile to ask for the value.",
    );
    return undefined;
  }
  if (spec.default !== undefined && spec.default !== null && spec.default !== false) {
    report(
      "dropped",
      path,
      "Lando 3 never asked this question, because the option's default always gave it a value.",
      "Add prompt.message to the flag in the generated Landofile to ask for the value in Lando 4.",
    );
    return undefined;
  }
  const type = interactive.type ?? "input";
  const asked =
    typeof type === "string" && Object.hasOwn(QUESTION_KINDS, type) ? QUESTION_KINDS[type] : undefined;
  if (asked === undefined) {
    cursor.mapTo(path);
    report(
      "dropped",
      [...path, "type"],
      `Lando 4 asks text, yes or no, list, and masked questions, not ${String(type)}.`,
      "Pass the value as a flag, or collect it inside the command.",
    );
    return undefined;
  }
  cursor.take([...path, "type"]);
  cursor.take([...path, "weight"]);
  const boolean = spec.boolean === true || spec.type === "boolean";
  if (boolean && asked !== "confirm") {
    report(
      "needs-review",
      [...path, "type"],
      "The option is boolean, so Lando 4 asks this question as yes or no.",
      "Review the question, or declare the flag without boolean.",
    );
  } else if (type === "number" || type === "editor") {
    report(
      "needs-review",
      [...path, "type"],
      `Lando 4 asks this ${type} question as one line of text and does not check the answer.`,
      "Validate the value inside the command.",
    );
  }
  return {
    // Lando 4 protects a secret-looking flag name whatever the question type, and masks its question.
    kind: boolean || asked === "confirm" ? "confirm" : isSecretInputName(name) ? "secret" : asked,
    interactive,
    weight: typeof interactive.weight === "number" ? interactive.weight : 0,
  };
};

/**
 * Moves the question onto the flag `out`, which already holds the option's own description,
 * choices, and default.
 */
export const applyQuestion = (
  name: string,
  question: LoweredQuestion,
  out: Record<string, unknown>,
  flagPath: Lando3Path,
  { cursor, report }: ClaimReporter,
): void => {
  const { kind, interactive } = question;
  const path = [...flagPath, "interactive"];
  for (const key of Object.keys(interactive)) {
    if (HANDLED_KEYS.has(key)) continue;
    report(
      "dropped",
      [...path, key],
      `${key} has no Lando 4 prompt field.`,
      "Remove it, or enforce it inside the command.",
    );
  }
  const message = lowerText(interactive.message, [...path, "message"], report);
  if (message === null) {
    cursor.mapTo(path);
    return;
  }
  if (message === undefined) {
    if (interactive.message !== undefined)
      report(
        "dropped",
        [...path, "message"],
        "A prompt message must be text.",
        "Set the converted flag's prompt.message.",
      );
    report(
      "generated",
      path,
      `The question had no message, so Lando 4 asks with the option name ${name}.`,
      "Review the generated prompt.message.",
    );
  } else cursor.take([...path, "message"]);
  const prompt = { message: message ?? name };
  if (kind === "secret") {
    out.sensitive = true;
    out.prompt = prompt;
    // Lando 4 refuses a sensitive flag that carries a default or choices.
    for (const key of ["default", "choices"]) {
      for (const [holder, at] of [
        [out, flagPath],
        [interactive, path],
      ] as const) {
        if (holder[key] === undefined) continue;
        if (holder === out) Reflect.deleteProperty(out, key);
        report(
          "dropped",
          [...at, key],
          `Lando 4 masks this question and protects its answer, and a sensitive flag takes no ${key}.`,
          "Remove it; pass the value when the task runs.",
        );
      }
    }
    return;
  }
  if (Object.hasOwn(interactive, "choices")) {
    cursor.mapTo([...path, "choices"]);
    const offered = readChoices(interactive.choices);
    if (kind !== "list") {
      report(
        "dropped",
        [...path, "choices"],
        "Only a list question offers choices.",
        "Remove the choices, or list them under the flag's choices.",
      );
    } else if (out.choices !== undefined) {
      if (offered === undefined || !sameValues(offered.values, out.choices)) {
        report(
          "dropped",
          [...path, "choices"],
          "A Lando 4 list question offers the flag's own choices.",
          "List the values to offer under the flag's choices.",
        );
      }
    } else if (offered === undefined) {
      report(
        "dropped",
        [...path, "choices"],
        "Lando 4 choices must be a list of plain values, so this question asks for text.",
        "List the allowed values as plain values under the flag's choices.",
      );
    } else {
      out.choices = offered.values;
      if (offered.named) {
        report(
          "needs-review",
          [...path, "choices"],
          "Lando 4 lists each choice by its value, not its display name.",
          "Review the choices.",
        );
      }
    }
  } else if (kind === "list" && out.choices === undefined) {
    report(
      "dropped",
      [...path, "type"],
      "A Lando 4 list question offers the flag's choices, and this option has none, so it asks for text.",
      "List the allowed values under the flag's choices.",
    );
  }
  cursor.take([...path, "default"]);
  if (!isSecretInputName(name)) adoptDefault(kind, interactive, out, path, report);
  else if (interactive.default !== undefined) dropProtected("default", path, report);
  out.prompt = prompt;
};

/** Lando 4 refuses a default or choices on an input whose name looks like a secret's. */
export const dropProtected = (key: "default" | "choices", path: Lando3Path, report: Report): void =>
  report(
    "dropped",
    [...path, key],
    `Lando 4 protects the value of an input with this name, which takes no ${key}.`,
    "Remove it; pass the value when the task runs.",
  );

/**
 * The question's default answer becomes the flag default, which Lando 4 offers as the answer and a
 * run without a terminal uses. A question only survives an option default of `false` (Lando 3 asked
 * because the value was false), and Enter then took the question's default, so it replaces that.
 */
const adoptDefault = (
  kind: Exclude<QuestionKind, "secret">,
  interactive: Readonly<Record<string, unknown>>,
  out: Record<string, unknown>,
  path: Lando3Path,
  report: Report,
): void => {
  if (!Object.hasOwn(interactive, "default") || interactive.default === out.default) return;
  const answer = interactive.default;
  const choices = Array.isArray(out.choices) ? out.choices : undefined;
  if (!(kind === "confirm" ? typeof answer === "boolean" : isScalar(answer))) {
    report(
      "dropped",
      [...path, "default"],
      kind === "confirm"
        ? "A yes or no question's default must be true or false."
        : "Lando 4 defaults must be a single string, number, or boolean.",
      "Set the flag default in the generated Landofile.",
    );
    return;
  }
  if (choices !== undefined && !choices.includes(String(answer))) {
    report(
      "dropped",
      [...path, "default"],
      "The question's default is not one of the choices, which Lando 4 rejects as a flag default.",
      "Set a listed value as the flag default.",
    );
    return;
  }
  if (out.default !== undefined) {
    report(
      "rewritten",
      [...path, "default"],
      "Lando 3 asked this question because the option's default was false, and Enter gave the question's default, so that is the flag default.",
      "Review the flag default.",
    );
  }
  out.default = choices === undefined ? answer : String(answer);
};
