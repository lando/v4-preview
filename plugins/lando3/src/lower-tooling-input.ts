/**
 * Lando 3 yargs `options` and positionals as Lando 4 `flags` and `args`.
 *
 * Lando 4 rejects a default outside the declared choices, a boolean flag with
 * choices or a non-boolean default, and a required input that also has a
 * default, so each such Lando 3 combination drops the part Lando 3 could never
 * have honored and reports it. An option's `interactive` question becomes the
 * flag's `prompt`.
 */
import { isLegacyTagged } from "@lando/sdk/landofile";
import { isSecretInputName } from "@lando/sdk/secrets";
import type { ClaimReporter } from "./claims.ts";
import type { Lando3Path } from "./contract.ts";
import { applyQuestion, isScalar, readQuestion } from "./lower-tooling-prompt.ts";
import { type V4Wire, asStringArray, hasPlainObjectPrototype } from "./lowering-contract.ts";
import { type Report, lowerText } from "./lowering-report.ts";

const POSITIONAL_TOKEN = /\[([^\]\s]+)\]|<([^>\s]+)>/gu;
/** A flag name an expression can read as `flags.<name>`; any other needs `flags["<name>"]`. */
const FLAG_MEMBER = /^[A-Za-z_][A-Za-z0-9_]*$/u;

const scalarChoices = (value: unknown): ReadonlyArray<string> | undefined =>
  Array.isArray(value) && value.every(isScalar) ? value.map(String) : undefined;

/** Keys shared by flags and args: description, default, choices, and a string `type`. */
const lowerCommonInput = (
  key: string,
  value: unknown,
  out: Record<string, unknown>,
  path: Lando3Path,
  { cursor, report }: ClaimReporter,
): boolean => {
  const fieldPath = [...path, key];
  switch (key) {
    case "describe":
    case "description": {
      const text = lowerText(cursor.take(fieldPath), fieldPath, report);
      if (typeof text === "string") out.description = text;
      else if (text === undefined)
        report(
          "dropped",
          fieldPath,
          "The input description must be text.",
          "Supply a description for the converted input.",
        );
      return true;
    }
    case "default":
      if (isScalar(value)) {
        cursor.take(fieldPath);
        out.default = value;
      } else
        report(
          "dropped",
          [...path, key],
          "Lando 4 defaults must be a single string, number, or boolean.",
          "Set a scalar default in the generated Landofile.",
        );
      return true;
    case "choices": {
      const choices = scalarChoices(value);
      if (choices !== undefined) {
        cursor.mapTo(fieldPath);
        out.choices = choices;
      } else
        report(
          "dropped",
          [...path, key],
          "Lando 4 choices must be a list of plain values.",
          "List the allowed values as strings.",
        );
      return true;
    }
    case "type":
      if (value !== "string" && value !== "boolean") {
        report(
          "dropped",
          [...path, key],
          `Lando 4 input carries string or boolean values, not ${String(value)}.`,
          "Validate the value inside the command instead.",
        );
      } else cursor.take(fieldPath);
      return true;
    default:
      return false;
  }
};

/** Resolves required/default/choices combinations, and names, that Lando 4 refuses to decode. */
const reconcile = (
  name: string,
  out: Record<string, unknown>,
  spec: Record<string, unknown>,
  path: Lando3Path,
  report: Report,
): void => {
  if (isSecretInputName(name))
    for (const key of ["default", "choices"]) {
      if (out[key] === undefined) continue;
      Reflect.deleteProperty(out, key);
      report(
        "dropped",
        [...path, key],
        `Lando 4 protects the value of an input with this name, which takes no ${key}.`,
        "Remove it; pass the value when the task runs.",
      );
    }
  const choices = asStringArray(out.choices);
  if (out.default !== undefined && choices !== undefined && !choices.includes(String(out.default))) {
    Reflect.deleteProperty(out, "default");
    report(
      "dropped",
      [...path, "default"],
      "The default is not one of the declared choices, which Lando 4 rejects.",
      "Add the default to the choices or pick a listed value.",
    );
  }
  if (out.required === true && out.default !== undefined) {
    Reflect.deleteProperty(out, "required");
    const key = ["demandOption", "required"].find((candidate) => Object.hasOwn(spec, candidate));
    report(
      "dropped",
      key === undefined ? path : [...path, key],
      "Input with a default is never missing, and Lando 4 rejects required with a default.",
      "Keep either the default or the requirement.",
    );
  }
};

export const lowerFlags = (
  options: unknown,
  path: Lando3Path,
  reporting: ClaimReporter,
  serviceFlags: ReadonlyMap<string, string>,
): V4Wire | undefined => {
  const { cursor, report } = reporting;
  cursor.take(path);
  if (options === undefined) return undefined;
  if (!hasPlainObjectPrototype(options) || isLegacyTagged(options)) {
    report("dropped", path, "Tooling options must be a mapping.", "Declare each option as a flag.");
    return undefined;
  }
  const flags: Record<string, unknown> = {};
  // Lando 4 asks in declaration order, so flags are written in the order Lando 3 asked.
  const weights = new Map<string, number>();
  for (const [name, spec] of Object.entries(options)) {
    const flagPath = [...path, name];
    const target = serviceFlags.get(name);
    if (!hasPlainObjectPrototype(spec) || isLegacyTagged(spec)) {
      report(
        "dropped",
        flagPath,
        "A Lando 3 option must be a mapping.",
        "Declare the flag by hand in the generated Landofile.",
      );
      continue;
    }
    cursor.take(flagPath);
    const out: Record<string, unknown> = {};
    const question = readQuestion(name, spec, flagPath, reporting);
    const boolean = spec.boolean === true || spec.type === "boolean" || question?.kind === "confirm";
    if (boolean) out.boolean = true;
    for (const [key, value] of Object.entries(spec)) {
      if (lowerCommonInput(key, value, out, flagPath, reporting)) continue;
      const fieldPath = [...flagPath, key];
      switch (key) {
        case "alias": {
          const aliases = asStringArray(value);
          if (aliases === undefined) {
            report(
              "dropped",
              fieldPath,
              "A flag alias must be text.",
              "Set a single alias on the converted flag.",
            );
            break;
          }
          cursor.mapTo(fieldPath);
          if (aliases[0] !== undefined) out.alias = aliases[0];
          aliases.slice(1).forEach((_alias, index) => {
            report(
              "dropped",
              Array.isArray(value) ? [...flagPath, key, index + 1] : [...flagPath, key],
              "Lando 4 flags take one alias.",
              "Use the first alias or the full flag name.",
            );
          });
          break;
        }
        case "boolean":
          cursor.take(fieldPath);
          break;
        case "passthrough":
          cursor.take(fieldPath);
          if (value === true && target !== undefined) {
            const read = FLAG_MEMBER.test(target) ? `flags.${target}` : `flags[${JSON.stringify(target)}]`;
            report(
              "needs-review",
              [...flagPath, key],
              `Lando 3 chose the service from this option and also passed it to the command as --${name}=<value>. Lando 4 only chooses the service from it.`,
              `Add --${name}={{ ${read} }} to every command that reads the option.`,
            );
          } else if (value === false && target === undefined) {
            report(
              "needs-review",
              fieldPath,
              `Lando 3 did not pass --${name} to the command; Lando 4 forwards declared flags unless the task uses their values.`,
              "Review whether the command accepts this flag. Remove the flag if the task does not need it.",
            );
          }
          break;
        // readQuestion and applyQuestion own the question.
        case "interactive":
          break;
        case "demandOption":
        case "required":
          cursor.take(fieldPath);
          if (value === true) out.required = true;
          break;
        default:
          report(
            "dropped",
            [...flagPath, key],
            `${key} has no Lando 4 flag field.`,
            "Remove it, or enforce it inside the command.",
          );
      }
    }
    const flag = target ?? name;
    if (question !== undefined) {
      applyQuestion(name, question, out, flagPath, reporting);
      if (out.prompt !== undefined) weights.set(flag, question.weight);
    }
    if (boolean) {
      if (out.choices !== undefined) {
        Reflect.deleteProperty(out, "choices");
        report(
          "dropped",
          [...flagPath, "choices"],
          "Lando 4 boolean flags take no choices.",
          "Remove the choices.",
        );
      }
      if (out.default !== undefined && typeof out.default !== "boolean") {
        Reflect.deleteProperty(out, "default");
        report(
          "dropped",
          [...flagPath, "default"],
          "A Lando 4 boolean flag default must be true or false.",
          "Set default: true or false.",
        );
      }
    }
    reconcile(flag, out, spec, flagPath, report);
    flags[flag] = out;
  }
  if (Object.keys(flags).length === 0) return undefined;
  const selector = [...serviceFlags.values()]
    .map((target) => ` The --${target} flag chooses the service and is not forwarded.`)
    .join("");
  report(
    "needs-review",
    path,
    `Options became flags. Lando 4 forwards unconsumed declared flags that have a value to the command as --name=value and rejects flags the task does not declare.${selector}`,
    "Review the flags and how the command reads them.",
  );
  return Object.fromEntries(
    Object.entries(flags).toSorted(([left], [right]) => (weights.get(left) ?? 0) - (weights.get(right) ?? 0)),
  );
};

/**
 * Positionals come from `[name]` / `<name>` tokens in the task key, in that
 * order, then from any `positionals` entries the key does not name.
 */
export const lowerPositionals = (
  tokenText: string,
  positionals: unknown,
  taskPath: Lando3Path,
  reporting: ClaimReporter,
): V4Wire | undefined | "invalid" => {
  const { cursor, report } = reporting;
  const tokens = [...tokenText.matchAll(POSITIONAL_TOKEN)].map((token) => ({
    name: (token[1] ?? token[2] ?? "").replace(/\.\.\.?$/u, ""),
    required: token[2] !== undefined,
    variadic: /\.\.\.?$/u.test(token[1] ?? token[2] ?? ""),
  }));
  const path = [...taskPath, "positionals"];
  cursor.take(path);
  const specs = hasPlainObjectPrototype(positionals) && !isLegacyTagged(positionals) ? positionals : {};
  if (positionals !== undefined && specs !== positionals)
    report(
      "dropped",
      path,
      "Tooling positionals must be a mapping.",
      "Declare positional arguments by name.",
    );
  const names = [...new Set([...tokens.map(({ name }) => name), ...Object.keys(specs)])];
  if (names.length === 0) return undefined;
  const args: Record<string, unknown> = {};
  let optionalSeen = false;
  for (const [order, name] of names.entries()) {
    const token = tokens.find((candidate) => candidate.name === name);
    const out: Record<string, unknown> = { order };
    if (token?.required === true) {
      if (optionalSeen) {
        report(
          "unsupported",
          taskPath,
          `Required argument ${name} follows an optional one, which Lando 4 rejects.`,
          "Reorder the arguments so required ones come first.",
        );
        return "invalid";
      }
      out.required = true;
    } else optionalSeen = true;
    if (token?.variadic === true) {
      report(
        "dropped",
        taskPath,
        `Argument ${name} accepted several values in Lando 3; Lando 4 args take one value each.`,
        "Pass extra values through a task without declared input, or add more args.",
      );
    }
    const spec = specs[name];
    const specPath = [...taskPath, "positionals", name];
    if (hasPlainObjectPrototype(spec) && !isLegacyTagged(spec)) {
      cursor.take(specPath);
      for (const [key, value] of Object.entries(spec)) {
        if (lowerCommonInput(key, value, out, specPath, reporting)) continue;
        if (key === "interactive") {
          report(
            "dropped",
            [...specPath, key],
            "Lando 3 asked questions for options only, never for positional arguments.",
            "Add prompt.message to the argument in the generated Landofile to ask for it in Lando 4.",
          );
          continue;
        }
        report(
          "dropped",
          [...specPath, key],
          `${key} has no Lando 4 argument field.`,
          "Remove it, or enforce it inside the command.",
        );
      }
      reconcile(name, out, spec, specPath, report);
    } else if (Object.hasOwn(specs, name))
      report(
        "dropped",
        specPath,
        "A positional argument's settings must be a mapping.",
        "Declare the argument's settings in the generated Landofile.",
      );
    args[name] = out;
  }
  report(
    "needs-review",
    tokens.length > 0 ? taskPath : [...taskPath, "positionals"],
    "Positional arguments became args. Lando 4 hands them to the command as $1 onward after any declared flags.",
    "Review the args and how the command reads them.",
  );
  return args;
};
