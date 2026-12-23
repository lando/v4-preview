import { doubleQuoteYamlScalar, isYamlPlainSafe, yamlMappingKeyText } from "@lando/sdk/yaml";
import { HTTPS_UPGRADE_PORT_ACTION, type HttpsUpgradePort } from "./https-upgrade.ts";

type YamlValue = string | number | boolean | null | HttpsUpgradePort | readonly YamlValue[] | YamlMapping;
type YamlMapping = { readonly [key: string]: YamlValue };

// Go templates run before YAML parsing, even in comments. The Unicode escape
// hides the opening delimiter from Go, but only double quotes decode it.
const quoteTemplateText = (value: string): string =>
  doubleQuoteYamlScalar(value).replaceAll("{{", "{\\u007b");

// The route-file comment is JSON, not YAML.
export const quoteRouteFileAppId = quoteTemplateText;

const emit = (value: YamlValue, indent: string): { readonly text: string; readonly block?: true } => {
  switch (typeof value) {
    case "string":
      return {
        text: value.includes("{{")
          ? quoteTemplateText(value)
          : isYamlPlainSafe(value)
            ? value
            : doubleQuoteYamlScalar(value),
      };
    case "boolean":
    case "number":
      return { text: String(value) };
    case "symbol":
      return { text: `"${HTTPS_UPGRADE_PORT_ACTION}"` };
    case "object": {
      if (value === null) return { text: "null" };
      const childIndent = `${indent}  `;
      if (Array.isArray(value)) {
        if (value.length === 0) return { text: "[]" };
        return {
          text: value.map((item: YamlValue) => `- ${emit(item, childIndent).text}`).join(`\n${indent}`),
          block: true,
        };
      }
      const lines = Object.entries<YamlValue>(value).map(([key, item]) => {
        // A template escape also increases the key's length; use an explicit key
        // so it cannot exceed go-yaml's implicit-key limit after escaping.
        const name = key.includes("{{")
          ? `? ${quoteTemplateText(key)}\n${indent}`
          : yamlMappingKeyText(key, indent);
        const child = emit(item, childIndent);
        return `${name}:${child.block ? `\n${childIndent}` : " "}${child.text}`;
      });
      return lines.length === 0 ? { text: "{}" } : { text: lines.join(`\n${indent}`), block: true };
    }
  }
};

export const renderDynamicYaml = (document: YamlMapping): string => `${emit(document, "").text}\n`;
