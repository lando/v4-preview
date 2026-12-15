import { evaluateTemplateEither, parseLandofileValueEither } from "@lando/sdk/expressions";
import { scalarKindsAt } from "@lando/sdk/landofile/execution-sites";
import type { ValidationIssuePath } from "@lando/sdk/schema";
import { quoteYamlScalar } from "@lando/sdk/yaml";
import { Result } from "effect";

export const hostEnvMember = (key: string): string | undefined => {
  if (!/^[A-Za-z_][A-Za-z0-9_]*(?![\s\S])/u.test(key)) return undefined;
  const template = `{{ env.${key} }}`;
  const parsed = parseLandofileValueEither(template, { filePath: "<landofile>" });
  // The evaluator also forbids some syntactically valid members (e.g. constructor).
  return Result.isSuccess(parsed) &&
    Result.isSuccess(evaluateTemplateEither(parsed.success, { env: { [key]: "" } }))
    ? template
    : undefined;
};

export const bareShellParameterName = (value: string): string | undefined =>
  /^\$([A-Za-z_][A-Za-z0-9_]*)$/u.exec(value)?.[1];

// Compose's `$$` escape, or a bare `$NAME` reference with the name captured.
const DOLLAR_TOKEN = /\$\$|\$([A-Za-z_][A-Za-z0-9_]*)/gu;

/**
 * The distinct bare `$NAME` references in plain authored text. A value that already holds an
 * expression or a Landofile escape has none: its author writes Lando syntax.
 */
export const bareShellParameterNames = (value: string): readonly string[] => {
  const parsed = parseLandofileValueEither(value, { filePath: "<landofile>" });
  const [only, ...rest] = Result.isSuccess(parsed) ? parsed.success.segments : [];
  // An Actions `${{ ... }}` span is copied verbatim, so a `{{ env.NAME }}` written into it would stay text.
  if (rest.length > 0 || only?.kind !== "LiteralSegment" || only.text !== value || value.includes("${{"))
    return [];
  return [...new Set([...value.matchAll(DOLLAR_TOKEN)].flatMap((match) => match[1] ?? []))];
};

/** `value` with each bare `$NAME` read from the host, or from the app directory for a leading `$PWD` in a host path. */
export const hostValueRewrite = (
  value: string,
  options: { readonly hostPath?: boolean } = {},
): { readonly text: string; readonly reads: "host" | "app-directory" | "both" } | undefined => {
  let appDirectory = false;
  const names = new Set<string>();
  const replace = (read: (name: string) => string | undefined) =>
    value.replace(DOLLAR_TOKEN, (match, name: string | undefined, offset: number) => {
      if (name === undefined) return match;
      // Only a whole leading path component names the app directory: `$PWD-data` is its sibling.
      const next = value[offset + match.length];
      const component = next === undefined || next === "/" || next === ":";
      if (options.hostPath === true && name === "PWD" && offset === 0 && component) {
        appDirectory = true;
        return ".";
      }
      names.add(name);
      return read(name) ?? match;
    });
  const text = replace(hostEnvMember);
  const host = names.size > 0;
  if ((!host && !appDirectory) || [...names].some((name) => hostEnvMember(name) === undefined))
    return undefined;
  // The rewrite must read each name and keep every other character: surrounding text such as
  // Compose's `$$` or a `{` can join an inserted `{{` into another token.
  const env = Object.fromEntries([...names].map((name) => [name, `$${name}`]));
  const parsed = parseLandofileValueEither(text, { filePath: "<landofile>" });
  const read = Result.isSuccess(parsed) ? evaluateTemplateEither(parsed.success, { env }) : undefined;
  if (read === undefined || Result.isFailure(read) || read.success !== replace(() => undefined))
    return undefined;
  return { text, reads: host && appDirectory ? "both" : host ? "host" : "app-directory" };
};

const listed = (names: readonly string[]) =>
  new Intl.ListFormat("en", { type: "conjunction" }).format(names.map((name) => `$${name}`));

export const bareShellParameterSuggestion = (
  value: unknown,
  path: ValidationIssuePath,
): string | undefined => {
  if (typeof value !== "string") return undefined;
  const name = bareShellParameterName(value);
  if (name === undefined) {
    const names = bareShellParameterNames(value);
    const rewrite =
      names.length === 0 || !scalarKindsAt(path).has("string") ? undefined : hostValueRewrite(value);
    return rewrite === undefined
      ? undefined
      : `Lando reads ${listed(names)} as literal text. Write ${quoteYamlScalar(rewrite.text)} to read the host value.`;
  }
  const host = hostEnvMember(name);
  if (host === undefined) return undefined;
  const kinds = scalarKindsAt(path);
  const expression = kinds.has("boolean")
    ? `{{ boolean(env.${name}) }}`
    : kinds.has("number")
      ? `{{ number(env.${name}) }}`
      : kinds.has("string")
        ? host
        : undefined;
  return expression === undefined
    ? undefined
    : `Lando reads ${value} as literal text. Write ${quoteYamlScalar(expression)} to read the host value.`;
};
