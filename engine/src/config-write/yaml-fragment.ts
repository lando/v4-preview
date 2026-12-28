import { emitLandofileYamlEither, isPlainRecord } from "@lando/sdk/landofile";
import { doubleQuoteYamlScalar, isYamlPlainSafe, yamlMappingKeyText } from "@lando/sdk/yaml";
import { Result } from "effect";

export const fragment = (key: string, value: unknown, indent: number, ending: string) => {
  const emitted = emitLandofileYamlEither({ [key]: value });
  if (Result.isFailure(emitted)) return Result.fail(emitted.failure.message);
  return Result.succeed(
    emitted.success
      .trimEnd()
      .split("\n")
      .map((line) => " ".repeat(indent) + line)
      .join(ending),
  );
};

/** A value on one line, spelled so that it reads the same inside a flow collection. */
export const flowFragment = (value: unknown): Result.Result<string, string> => {
  if (typeof value === "string" && value.isWellFormed())
    return Result.succeed(isYamlPlainSafe(value) ? value : doubleQuoteYamlScalar(value));
  if (Array.isArray(value))
    return Result.map(Result.all(value.map(flowFragment)), (items) => `[${items.join(", ")}]`);
  if (isPlainRecord(value))
    return Result.map(
      Result.all(
        Object.entries(value).map(([key, item]) =>
          Result.map(flowFragment(item), (text) => `${yamlMappingKeyText(key, "")}: ${text}`),
        ),
      ),
      (entries) => `{${entries.join(", ")}}`,
    );
  return Result.map(fragment("value", value, 0, "\n"), (line) => line.slice("value: ".length));
};

/** One item without its marker, with continuation lines aligned under its first key. */
export const itemFragment = (value: unknown, contentIndent: number) => {
  // Block form cannot hold a list directly inside a list.
  if (Array.isArray(value)) return Result.map(flowFragment(value), (text) => [text]);
  const emitted = emitLandofileYamlEither({ value: [value] });
  if (Result.isFailure(emitted)) return Result.fail(emitted.failure.message);
  const [first = "", ...rest] = emitted.success.trimEnd().split("\n").slice(1);
  return Result.succeed([
    first.slice("  - ".length),
    ...rest.map((line) => " ".repeat(contentIndent) + line.slice("    ".length)),
  ]);
};
