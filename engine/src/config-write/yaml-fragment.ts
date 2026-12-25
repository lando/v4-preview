import { emitLandofileYamlEither } from "@lando/sdk/landofile";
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

/** One item without its marker, with continuation lines aligned under its first key. */
export const itemFragment = (value: unknown, contentIndent: number) => {
  const emitted = emitLandofileYamlEither({ value: [value] });
  if (Result.isFailure(emitted)) return Result.fail(emitted.failure.message);
  const [first = "", ...rest] = emitted.success.trimEnd().split("\n").slice(1);
  return Result.succeed([
    first.slice("  - ".length),
    ...rest.map((line) => " ".repeat(contentIndent) + line.slice("    ".length)),
  ]);
};
