import type { LandofileShape, ValidationIssuePath } from "@lando/sdk/schema";

type ConfigDefinition = NonNullable<LandofileShape["configs"]>[string];

/** Where a top-level config's bytes come from, or why Lando cannot supply them. */
export type ConfigSource =
  | { readonly kind: "file"; readonly file: string }
  | { readonly kind: "content"; readonly content: string }
  | {
      readonly kind: "invalid";
      readonly path: ValidationIssuePath;
      readonly message: string;
      readonly remediation: string;
    };

export const configSource = (name: string, definition: ConfigDefinition): ConfigSource => {
  const { file, content } = definition;
  if (definition.external === true)
    return {
      kind: "invalid",
      path: ["configs", name, "external"],
      message: `Compose config ${name} uses external: true, which Lando does not realize.`,
      remediation: `Remove external and set configs.${name}.content to the text, or configs.${name}.file to a host file.`,
    };
  if (file !== undefined && content !== undefined)
    return {
      kind: "invalid",
      path: ["configs", name],
      message: `Compose config ${name} sets both file and content.`,
      remediation: `Keep either configs.${name}.file or configs.${name}.content.`,
    };
  if (content !== undefined) return { kind: "content", content };
  if (file !== undefined && file.length > 0) return { kind: "file", file };
  return {
    kind: "invalid",
    path: ["configs", name],
    message: `Compose config ${name} has no source.`,
    remediation: `Set configs.${name}.content to the text, or configs.${name}.file to a readable host file.`,
  };
};
