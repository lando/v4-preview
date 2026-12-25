import type { ToolingInputDeclaration, ToolingInvocationInput } from "@lando/sdk/schema";
import { collectSensitiveInputTokens } from "@lando/sdk/secrets";

export const toolingInputRedactionTokens = (
  declarations: readonly ToolingInputDeclaration[],
  invocation: ToolingInvocationInput,
): readonly string[] => {
  const tokens: string[] = [];
  for (const declaration of declarations) {
    switch (invocation._tag) {
      case "NamedMaps":
        for (const group of ["flags", "args"] as const) {
          const definitions = Object.fromEntries(
            declaration[group].map((field) => [field.name, { sensitive: field.sensitive }]),
          );
          tokens.push(...collectSensitiveInputTokens(invocation[group], definitions));
        }
        break;
      case "RawArgv": {
        let positional = 0;
        let parsingFlags = true;
        for (let index = 0; index < invocation.argv.length; index++) {
          const token = invocation.argv[index];
          if (token === undefined) break;
          if (parsingFlags && token === "--") {
            parsingFlags = false;
            continue;
          }
          if (parsingFlags && token.startsWith("-") && token !== "-") {
            const long = token.startsWith("--");
            const option = token.slice(long ? 2 : 1);
            const equals = option.indexOf("=");
            const key = equals < 0 ? option : option.slice(0, equals);
            const flag = declaration.flags.find((field) => (long ? field.name === key : field.alias === key));
            if (flag?.sensitive && (!flag.boolean || equals >= 0)) {
              const value = equals < 0 ? invocation.argv[index + 1] : option.slice(equals + 1);
              // Boolean switches have no secret string value, but malformed payloads still need protection.
              if (value !== undefined && (!flag.boolean || (value !== "true" && value !== "false")))
                tokens.push(value);
            }
            if (flag !== undefined && !flag.boolean && equals < 0) index++;
          } else {
            if (declaration.args[positional]?.sensitive) tokens.push(token);
            positional++;
          }
        }
        break;
      }
      default:
        return invocation satisfies never;
    }
  }
  return [...new Set(tokens.filter((token) => token.length > 0))];
};
