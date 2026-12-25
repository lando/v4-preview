import { ToolingInputError } from "@lando/sdk/errors";
import type {
  NormalizedToolingArg,
  NormalizedToolingFlag,
  ToolingInputDeclaration,
  ToolingInputRevision,
  ToolingInputValues,
  ToolingInvocationInput,
} from "@lando/sdk/schema";
import { Result } from "effect";
import {
  inputLabel,
  inputOptionRemedy,
  inputTypeRemedy,
  missingInputRemedy,
  unknownInputRemedy,
} from "./input-remedy.ts";
import type { ToolingServiceRef } from "./tooling-normalize.ts";

export interface ToolingInputSubject {
  readonly name: string;
  readonly source?: { readonly path: string; readonly task: string };
}

interface ToolingInputProblem {
  readonly message: string;
  readonly reason: NonNullable<ToolingInputError["reason"]>;
  readonly kind: NonNullable<ToolingInputError["kind"]>;
  /** Left out when the input has no name, or when its name could hold a value. */
  readonly field?: string;
  readonly remediation: string;
}

const toolingInputError = (subject: ToolingInputSubject, problem: ToolingInputProblem): ToolingInputError =>
  new ToolingInputError({
    ...problem,
    tool: subject.name,
    ...(subject.source === undefined ? {} : { source: subject.source }),
  });

/** Refuses a `yes` that is not true or false, as a named flag or as typed `--yes=<value>`. */
export const consentTypeError = (subject: ToolingInputSubject): ToolingInputError =>
  toolingInputError(subject, {
    message: "Flag yes needs true or false.",
    reason: "type",
    kind: "flag",
    field: "yes",
    remediation: inputTypeRemedy("yes", "true or false"),
  });

const unknownInput = (
  subject: ToolingInputSubject,
  declaration: ToolingInputDeclaration,
  kind: "flag" | "arg",
  field: string,
): ToolingInputError =>
  toolingInputError(subject, {
    message: `Unknown ${inputLabel(kind)} ${field}.`,
    reason: "unknown",
    kind,
    field,
    remediation: unknownInputRemedy(
      `lando ${subject.name}`,
      kind,
      field,
      (kind === "flag" ? declaration.flags : declaration.args).map(({ name }) => name),
    ),
  });

const missingInput = (
  subject: ToolingInputSubject,
  kind: "flag" | "arg",
  { name, choices }: Pick<NormalizedToolingFlag | NormalizedToolingArg, "name" | "choices">,
): ToolingInputError =>
  toolingInputError(subject, {
    message: `Missing required ${inputLabel(kind)} ${name}.`,
    reason: "required",
    kind,
    field: name,
    remediation: missingInputRemedy(name, choices),
  });

const wrongType = (
  subject: ToolingInputSubject,
  kind: "flag" | "arg",
  field: string,
  expected: "true or false" | "a string",
): ToolingInputError =>
  toolingInputError(subject, {
    message: `Invalid type for ${inputLabel(kind)} ${field}.`,
    reason: "type",
    kind,
    field,
    remediation: inputTypeRemedy(field, expected),
  });

const undeclaredChoice = (
  subject: ToolingInputSubject,
  kind: "flag" | "arg",
  field: string,
  value: string,
  choices: ReadonlyArray<string>,
): ToolingInputError =>
  toolingInputError(subject, {
    message: `${kind === "flag" ? "Flag" : "Argument"} ${field} must match a declared choice.`,
    reason: "option",
    kind,
    field,
    remediation: inputOptionRemedy(field, value, choices),
  });

const refusedRaw = (subject: ToolingInputSubject, message: string, remediation: string): ToolingInputError =>
  toolingInputError(subject, { message, reason: "strict", kind: "raw", remediation });

/**
 * Takes Lando's own `yes` off the named flags of a destructive target, which cannot declare one.
 * Any other target keeps its flags: a `yes` there is the task's input, or unknown.
 */
export const takeNamedConsent = (
  target: ToolingInputSubject & { readonly destructive: boolean },
  flags: Readonly<Record<string, unknown>>,
): Result.Result<
  { readonly yes: boolean; readonly flags: Readonly<Record<string, unknown>> },
  ToolingInputError
> => {
  if (!target.destructive || !Object.hasOwn(flags, "yes")) return Result.succeed({ yes: false, flags });
  const { yes, ...declared } = flags;
  return typeof yes === "boolean"
    ? Result.succeed({ yes, flags: declared })
    : Result.fail(consentTypeError(target));
};

export const validateToolingInputRevision = (
  subject: ToolingInputSubject,
  declaration: ToolingInputDeclaration,
  expectedInputRevision?: ToolingInputRevision,
): Result.Result<void, ToolingInputError> =>
  expectedInputRevision === undefined || declaration.revision === expectedInputRevision
    ? Result.succeed(undefined)
    : Result.fail(
        new ToolingInputError({
          message: `Tooling input declarations changed for ${subject.name}.`,
          tool: subject.name,
          ...(subject.source === undefined ? {} : { source: subject.source }),
          remediation: "Reconnect the MCP client or re-resolve the command catalog, then retry.",
        }),
      );

const ownValue = (values: Readonly<Record<string, unknown>>, name: string): unknown =>
  Object.hasOwn(values, name) ? values[name] : undefined;

const readRawInput = (
  subject: ToolingInputSubject,
  declaration: ToolingInputDeclaration,
  argv: readonly string[],
): Result.Result<
  { readonly flags: Readonly<Record<string, unknown>>; readonly args: Readonly<Record<string, unknown>> },
  ToolingInputError
> => {
  const flags = new Map<string, unknown>();
  const positionals: string[] = [];
  let parsingFlags = true;
  for (let index = 0; index < argv.length; index++) {
    const token = argv[index];
    if (token === undefined) break;
    if (parsingFlags && token === "--") {
      parsingFlags = false;
      continue;
    }
    if (!parsingFlags || !token.startsWith("-") || token === "-") {
      positionals.push(token);
      continue;
    }
    const long = token.startsWith("--");
    const option = token.slice(long ? 2 : 1);
    const equals = option.indexOf("=");
    const key = equals < 0 ? option : option.slice(0, equals);
    const flag = declaration.flags.find((candidate) =>
      long ? candidate.name === key : candidate.alias === key,
    );
    if (flag === undefined)
      return Result.fail(
        // Only a plain long name is safe to repeat: `-psecret` can hold a value.
        long && /^[a-z][\w-]*$/iu.test(key)
          ? unknownInput(subject, declaration, "flag", key)
          : toolingInputError(subject, {
              message: "Unknown tooling flag.",
              reason: "unknown",
              kind: "flag",
              remediation: unknownInputRemedy(
                `lando ${subject.name}`,
                "flag",
                undefined,
                declaration.flags.map(({ name }) => name),
              ),
            }),
      );
    if (flag.boolean) {
      const value = equals < 0 ? "true" : option.slice(equals + 1);
      if (value !== "true" && value !== "false")
        return Result.fail(wrongType(subject, "flag", flag.name, "true or false"));
      flags.set(flag.name, value === "true");
      continue;
    }
    const value = equals >= 0 ? option.slice(equals + 1) : argv[index + 1];
    if (value === undefined || (equals < 0 && value.startsWith("-") && value !== "-"))
      return Result.fail(
        toolingInputError(subject, {
          message: `Flag ${flag.name} needs a value.`,
          reason: "type",
          kind: "flag",
          field: flag.name,
          remediation:
            flag.choices === undefined
              ? inputTypeRemedy(flag.name, "a value")
              : inputOptionRemedy(flag.name, undefined, flag.choices),
        }),
      );
    flags.set(flag.name, value);
    if (equals < 0) index++;
  }
  if (!declaration.acceptsArguments && positionals.length > 0)
    return Result.fail(
      refusedRaw(
        subject,
        "Tooling command does not accept positional arguments.",
        `Remove the arguments. lando ${subject.name} takes none.`,
      ),
    );
  if (positionals.length > declaration.args.length)
    return Result.fail(
      refusedRaw(
        subject,
        "Too many positional arguments.",
        declaration.args.length === 0
          ? `Remove the arguments. lando ${subject.name} takes none.`
          : `Remove the extra arguments. lando ${subject.name} takes: ${declaration.args.map(({ name }) => name).join(", ")}.`,
      ),
    );
  return Result.succeed({
    flags: Object.fromEntries(flags),
    args: Object.fromEntries(
      declaration.args.flatMap((arg, index) => {
        const value = positionals[index];
        return value === undefined ? [] : [[arg.name, value]];
      }),
    ),
  });
};

interface SuppliedToolingInput {
  readonly flags: Readonly<Record<string, unknown>>;
  readonly args: Readonly<Record<string, unknown>>;
}

/** What the invocation itself supplies by declared name, before answers and defaults. */
const readSuppliedInput = (
  subject: ToolingInputSubject,
  declaration: ToolingInputDeclaration,
  invocation: ToolingInvocationInput,
): Result.Result<SuppliedToolingInput, ToolingInputError> => {
  const declared = declaration.flags.length + declaration.args.length > 0;
  let supplied: SuppliedToolingInput;
  switch (invocation._tag) {
    case "RawArgv": {
      if (!declared) {
        if (!declaration.acceptsArguments && invocation.argv.length > 0)
          return Result.fail(
            refusedRaw(
              subject,
              "Tooling command does not accept arguments.",
              `Remove the arguments. lando ${subject.name} takes none.`,
            ),
          );
        return Result.succeed({ flags: {}, args: {} });
      }
      const parsed = readRawInput(subject, declaration, invocation.argv);
      if (Result.isFailure(parsed)) return Result.fail(parsed.failure);
      supplied = parsed.success;
      break;
    }
    case "NamedMaps":
      if ((invocation.passthroughArgv?.length ?? 0) > 0) {
        if (declared || Object.keys(invocation.args).length > 0)
          return Result.fail(
            refusedRaw(
              subject,
              "Named declared inputs cannot be mixed with a raw argument tail.",
              "Remove the raw arguments, and pass each declared input by name.",
            ),
          );
        if (!declaration.acceptsArguments)
          return Result.fail(
            refusedRaw(
              subject,
              "Tooling command does not accept positional arguments.",
              `Remove the raw arguments. lando ${subject.name} takes none.`,
            ),
          );
      }
      supplied = invocation;
      break;
    default:
      return invocation satisfies never;
  }
  const unknownFlag = Object.keys(supplied.flags).find(
    (key) => !declaration.flags.some((flag) => flag.name === key),
  );
  if (unknownFlag !== undefined) return Result.fail(unknownInput(subject, declaration, "flag", unknownFlag));
  const unknownArg = Object.keys(supplied.args).find(
    (key) => !declaration.args.some((arg) => arg.name === key),
  );
  if (unknownArg !== undefined) return Result.fail(unknownInput(subject, declaration, "arg", unknownArg));
  return Result.succeed(supplied);
};

const NO_ANSWERS: ToolingInputValues = { flags: {}, args: {} };

const bindSuppliedInput = (
  subject: ToolingInputSubject,
  declaration: ToolingInputDeclaration,
  supplied: SuppliedToolingInput,
  answers: ToolingInputValues,
): Result.Result<ToolingInputValues, ToolingInputError> => {
  const flags = new Map<string, string | boolean>();
  const args = new Map<string, string>();
  for (const flag of declaration.flags) {
    const value = Object.hasOwn(supplied.flags, flag.name)
      ? supplied.flags[flag.name]
      : (ownValue(answers.flags, flag.name) ?? flag.default);
    if (value === undefined && !Object.hasOwn(supplied.flags, flag.name)) {
      if (flag.required) return Result.fail(missingInput(subject, "flag", flag));
      continue;
    }
    if (flag.boolean) {
      if (typeof value !== "boolean")
        return Result.fail(wrongType(subject, "flag", flag.name, "true or false"));
    } else {
      if (typeof value !== "string") return Result.fail(wrongType(subject, "flag", flag.name, "a string"));
      if (flag.choices !== undefined && !flag.choices.includes(value))
        return Result.fail(undeclaredChoice(subject, "flag", flag.name, value, flag.choices));
    }
    flags.set(flag.name, value);
  }
  for (const arg of declaration.args) {
    const value = Object.hasOwn(supplied.args, arg.name)
      ? supplied.args[arg.name]
      : (ownValue(answers.args, arg.name) ?? arg.default);
    if (value === undefined && !Object.hasOwn(supplied.args, arg.name)) {
      if (arg.required) return Result.fail(missingInput(subject, "arg", arg));
      continue;
    }
    if (typeof value !== "string") return Result.fail(wrongType(subject, "arg", arg.name, "a string"));
    if (arg.choices !== undefined && !arg.choices.includes(value))
      return Result.fail(undeclaredChoice(subject, "arg", arg.name, value, arg.choices));
    args.set(arg.name, value);
  }
  return Result.succeed({ flags: Object.fromEntries(flags), args: Object.fromEntries(args) });
};

/**
 * Binds what the invocation supplies, then `answers` an interactive caller collected for inputs
 * it left out, then declared defaults. Answers pass the same type and choice checks as supplied
 * values and never replace one.
 */
export const bindToolingInput = (
  subject: ToolingInputSubject,
  declaration: ToolingInputDeclaration,
  invocation: ToolingInvocationInput,
  answers: ToolingInputValues = NO_ANSWERS,
): Result.Result<ToolingInputValues, ToolingInputError> => {
  const supplied = readSuppliedInput(subject, declaration, invocation);
  return Result.isFailure(supplied)
    ? Result.fail(supplied.failure)
    : bindSuppliedInput(subject, declaration, supplied.success, answers);
};

type Asking<Input extends { readonly prompt?: unknown }> = Input & {
  readonly prompt: NonNullable<Input["prompt"]>;
};
const asks = <Input extends { readonly prompt?: unknown }>(input: Input): input is Asking<Input> =>
  input.prompt !== undefined;

/** Declared inputs that ask for their value and that an invocation left out. */
export interface UnansweredToolingInput {
  readonly flags: ReadonlyArray<Asking<NormalizedToolingFlag>>;
  readonly args: ReadonlyArray<Asking<NormalizedToolingArg>>;
}

/**
 * The inputs an interactive caller may ask for: those that declare `prompt` and that the
 * invocation does not supply. What the invocation does supply is refused here first, so no
 * question is asked for a call that cannot run.
 */
export const unansweredToolingInput = (
  subject: ToolingInputSubject,
  declaration: ToolingInputDeclaration,
  invocation: ToolingInvocationInput,
): Result.Result<UnansweredToolingInput, ToolingInputError> => {
  const read = readSuppliedInput(subject, declaration, invocation);
  if (Result.isFailure(read)) return Result.fail(read.failure);
  const supplied = read.success;
  const flags = declaration.flags.filter(asks).filter((flag) => !Object.hasOwn(supplied.flags, flag.name));
  const args = declaration.args.filter(asks).filter((arg) => !Object.hasOwn(supplied.args, arg.name));
  if (flags.length + args.length === 0) return Result.succeed({ flags, args });
  const asked = {
    flags: new Set(flags.map(({ name }) => name)),
    args: new Set(args.map(({ name }) => name)),
  };
  // An input about to be asked for is not missing yet.
  const checked = bindSuppliedInput(
    subject,
    {
      ...declaration,
      flags: declaration.flags.map((flag) =>
        asked.flags.has(flag.name) ? { ...flag, required: false } : flag,
      ),
      args: declaration.args.map((arg) => (asked.args.has(arg.name) ? { ...arg, required: false } : arg)),
    },
    supplied,
    NO_ANSWERS,
  );
  return Result.isFailure(checked) ? Result.fail(checked.failure) : Result.succeed({ flags, args });
};

export const lowerToolingInput = (
  subject: ToolingInputSubject,
  declaration: ToolingInputDeclaration,
  values: ToolingInputValues,
): Result.Result<readonly string[], ToolingInputError> => {
  const argv = declaration.flags.flatMap((flag) => {
    const value = ownValue(values.flags, flag.name);
    return typeof value === "string" ? [`--${flag.name}=${value}`] : value === true ? [`--${flag.name}`] : [];
  });
  const positionals: string[] = [];
  let omitted: string | undefined;
  for (const arg of declaration.args) {
    const value = ownValue(values.args, arg.name);
    if (typeof value !== "string") {
      omitted ??= arg.name;
      continue;
    }
    if (omitted !== undefined)
      return Result.fail(
        toolingInputError(subject, {
          message: `Positional argument ${omitted} cannot be omitted before a later value.`,
          reason: "required",
          kind: "arg",
          field: omitted,
          remediation: missingInputRemedy(
            omitted,
            declaration.args.find(({ name }) => name === omitted)?.choices,
          ),
        }),
      );
    positionals.push(value);
  }
  return Result.succeed([...argv, ...positionals]);
};

export const resolveServiceRef = (
  ref: ToolingServiceRef | undefined,
  values: ToolingInputValues,
  task?: ToolingInputSubject,
): Result.Result<string | undefined, ToolingInputError> => {
  if (ref === undefined) return Result.succeed(undefined);
  switch (ref.kind) {
    case "host":
      return Result.succeed(":host");
    case "service":
      return Result.succeed(ref.name);
    case "flag": {
      const value = ownValue(values.flags, ref.flag);
      return typeof value === "string" && value.length > 0 && !value.startsWith(":")
        ? Result.succeed(value)
        : Result.fail(
            toolingInputError(task ?? { name: ref.flag }, {
              message: `Service flag ${ref.flag} needs a non-empty service name without a leading colon.`,
              reason: value === undefined ? "required" : "option",
              kind: "flag",
              field: ref.flag,
              remediation: `Pass the name of a service in this app for ${ref.flag}.`,
            }),
          );
    }
    default:
      return ref satisfies never;
  }
};
