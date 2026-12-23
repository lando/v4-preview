import { isYamlPlainSafe, quoteYamlScalar, yamlMappingKeyText } from "@lando/sdk/yaml";

// Traefik's file provider runs every dynamic file through Go text/template
// before YAML parsing. Double-quoting and rewriting each `{{` as `{\u007b`
// hides template delimiters from Go while YAML 1.2 and JSON decode it back to `{{`.
// The plain forms below never contain `{`, so any text with `{{` is already quoted.
export const quoteTraefikScalar = (value: string): string =>
  quoteYamlScalar(value).replaceAll("{{", "{\\u007b");

export const traefikScalarText = (value: string): string =>
  isYamlPlainSafe(value) ? value : quoteTraefikScalar(value);

export const traefikMappingKeyText = (key: string, indent: string, style?: "quoted" | "flow"): string =>
  yamlMappingKeyText(key, indent, style).replaceAll("{{", "{\\u007b");
