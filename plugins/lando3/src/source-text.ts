/**
 * Lando 4 reads `{{` and `${` in a Landofile as its own syntax, so every text a service holds is rewritten once,
 * before anything else looks at it.
 *
 * Lando 3 gave some settings to Compose, which filled in `$NAME` and `${NAME}` from the computer Lando ran on, or
 * left them empty, and read `$$` as one `$`. Every other setting reached a container as written.
 */
import { encodeExpressionLiteral } from "@lando/sdk/expressions";
import { isLegacyTagged } from "@lando/sdk/landofile";
import type { ConfigTranslateDiagnostic } from "@lando/sdk/schema";
import { withoutShellDirectory } from "./compose-volume-entries.ts";
import { type ServiceLoweringContext, hasPlainObjectPrototype } from "./lowering-contract.ts";
import { needsReviewServiceKey, rewrittenServiceKey } from "./service-diagnostics.ts";

/** The settings Lando 3 wrote to a Compose file. */
const COMPOSE_SETTINGS: ReadonlySet<string> = new Set([
  "command",
  "creds",
  "entrypoint",
  "environment",
  "image",
  "labels",
  "overrides",
  "path",
  "ports",
  "services",
  "user",
  "volumes",
  "working_dir",
]);

const REFERENCE = /\$\$|\$\{([A-Za-z_]\w*)(?:(:?[-?+])([^${}]*))?\}|\$([A-Za-z_]\w*)|[^$]+|\$/gu;

const NESTED = /\$\{\w+:?[-?+][^{}]*\$\{[^{}]*\}[^{}]*\}/u;

/** The text Compose made of a setting, with an expression for each variable it filled in. */
const fromCompose = (text: string, names: Set<string>): string => {
  let plain = "";
  let result = "";
  // `$$` before `{` is text, so literal stretches are encoded whole.
  const endPlain = (): void => {
    result += encodeExpressionLiteral(plain);
    plain = "";
  };
  for (const [match, braced, operator, argument = "", bare] of text.matchAll(REFERENCE)) {
    const name = braced ?? bare;
    if (name === undefined) {
      plain += match === "$$" ? "$" : match;
      continue;
    }
    endPlain();
    names.add(name);
    const fallback = argument.replaceAll("\\", "\\\\").replaceAll("'", "\\'");
    // Compose stopped when a variable marked with `?` was missing, and left any other one empty.
    if (operator === "+" || operator === ":+") {
      const missing = operator === "+" ? "null" : "''";
      result += `{{ ne(default(env.${name}, ${missing}), ${missing}) ? '${fallback}' : '' }}`;
    } else {
      result +=
        operator?.endsWith("?") === true ? `{{ env.${name} }}` : `{{ default(env.${name}, '${fallback}') }}`;
    }
  }
  endPlain();
  return result;
};

const EXPRESSION = /\{\{ (?:default\(|ne\(default\()?env\.\w+[^}]*\}\}|\ue000/gu;

/** Split a command, keeping each expression whole. */
export const splitAround = <A>(
  command: string,
  split: (text: string) => A,
): { readonly result: A; readonly restore: (word: string) => string } => {
  const tokens: string[] = [];
  const result = split(command.replace(EXPRESSION, (match) => `\ue000${tokens.push(match) - 1}\ue001`));
  const restore = (word: string): string =>
    word.replace(/\ue000(\d+)\ue001/gu, (held, index: string) => tokens[Number(index)] ?? held);
  return { result, restore };
};

type Change = (text: string) => string;
const mapText = (value: unknown, change: Change): unknown => {
  if (typeof value === "string") return change(value);
  if (Array.isArray(value)) return value.map((item: unknown) => mapText(item, change));
  if (!hasPlainObjectPrototype(value) || isLegacyTagged(value)) return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, mapText(item, change)]));
};

/** `$PWD` or `$HOME` at the start of a volume's source has its own spelling in Lando 4, written later. */
const DIRECTORY = /^\$(?:\w+|\{\w+\})/u;
const mapVolume = (entry: unknown, change: Change): unknown => {
  if (withoutShellDirectory(entry) === entry) return mapText(entry, change);
  const kept = (text: string): string => {
    const [directory = ""] = DIRECTORY.exec(text) ?? [];
    return `${directory}${change(text.slice(directory.length))}`;
  };
  return mapText(entry, kept);
};
const mapVolumes = (value: unknown, change: Change): unknown =>
  Array.isArray(value) ? value.map((entry: unknown) => mapVolume(entry, change)) : mapText(value, change);

/** The settings of a service, without the commands that hold nothing, which are no command. */
const settingsOf = (service: Record<string, unknown>) =>
  Object.entries(service).filter(
    ([key, value]) =>
      !["command", "entrypoint"].includes(key) ||
      !(value === "" || value === null || (Array.isArray(value) && value.length === 0)),
  );

/** A service with its text as Lando 4 has to write it. */
export const lando4Text = (
  service: unknown,
  ctx: ServiceLoweringContext,
): { readonly service: unknown; readonly diagnostics: readonly ConfigTranslateDiagnostic[] } => {
  const diagnostics: ConfigTranslateDiagnostic[] = [];
  if (!hasPlainObjectPrototype(service) || isLegacyTagged(service)) return { service, diagnostics };
  const convert = (value: unknown, relative: readonly string[]): unknown => {
    const names = new Set<string>();
    const nested: string[] = [];
    const change: Change = (text) => {
      const [reference] = NESTED.exec(text) ?? [];
      if (reference === undefined) return fromCompose(text, names);
      nested.push(reference);
      return encodeExpressionLiteral(text);
    };
    const converted = relative.at(-1) === "volumes" ? mapVolumes(value, change) : mapText(value, change);
    if (nested.length > 0)
      diagnostics.push(
        needsReviewServiceKey({
          ctx,
          relative,
          message: `Lando 3 filled in ${nested.join(", ")} from your computer. Lando 4 can't read a variable inside another one's default, so this stays as written.`,
          remediation: "Write the value itself, or name one variable.",
        }),
      );
    if (names.size > 0) {
      const list = [...names].map((name) => `$${name}`).join(", ");
      diagnostics.push(
        rewrittenServiceKey({
          ctx,
          relative,
          message: `Lando 3 filled in ${list} from your computer, not from the container, so this reads ${names.size === 1 ? "it" : "them"} from env.`,
          remediation: "If you meant a variable of the container, write $NAME there instead.",
        }),
      );
    }
    return converted;
  };
  // An API 4 service's image is a Dockerfile, and a command of several lines is a script of its own.
  const isScript = (key: string, value: unknown): boolean =>
    service.api === 4 && (key === "image" || (typeof value === "string" && value.includes("\n")));
  const converted = Object.fromEntries(
    settingsOf(service).map(([key, value]) => {
      if (!COMPOSE_SETTINGS.has(key) || isScript(key, value))
        return [key, mapText(value, encodeExpressionLiteral)];
      if (
        (key === "overrides" || key === "services") &&
        hasPlainObjectPrototype(value) &&
        !isLegacyTagged(value)
      )
        return [
          key,
          Object.fromEntries(settingsOf(value).map(([name, item]) => [name, convert(item, [key, name])])),
        ];
      return [key, convert(value, [key])];
    }),
  );
  return { service: converted, diagnostics };
};
