import type { ToolingInputDeclaration, ToolingInvocationInput } from "@lando/sdk/schema";
import { collectSensitiveInputTokens, isSecretEnvName, isTokenCountField } from "@lando/sdk/secrets";

/** A name that counts tokens is not sensitive by itself, so each supplied value under it is judged. */
const isSensitive = (
  field: { readonly name: string; readonly sensitive: boolean },
  value: unknown,
): boolean => field.sensitive || (isSecretEnvName(field.name) && !isTokenCountField(field.name, value));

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
            declaration[group].map((field) => [
              field.name,
              { sensitive: isSensitive(field, invocation[group][field.name]) },
            ]),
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
            const value = equals < 0 ? invocation.argv[index + 1] : option.slice(equals + 1);
            if (flag !== undefined && isSensitive(flag, value) && (!flag.boolean || equals >= 0)) {
              // Boolean switches have no secret string value, but malformed payloads still need protection.
              if (value !== undefined && (!flag.boolean || (value !== "true" && value !== "false")))
                tokens.push(value);
            }
            if (flag !== undefined && !flag.boolean && equals < 0) index++;
          } else {
            const arg = declaration.args[positional];
            if (arg !== undefined && isSensitive(arg, token)) tokens.push(token);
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
