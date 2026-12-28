import type { YamlFlowProblem } from "./reader.ts";

/** Wording every document shares. It never repeats authored text, which `config.yml` errors must not echo. */
export const yamlFlowProblemText = (
  problem: YamlFlowProblem,
): { readonly message: string; readonly remediation?: string } => {
  if (problem.form === "expression")
    return {
      message: "YAML reads an unquoted {{ }} expression as a nested inline mapping",
      remediation: 'Quote the whole value, such as "{{ name }}".',
    };
  const kind = problem.opener === "{" ? "mapping" : "list";
  switch (problem.form) {
    case "root-mapping":
      return {
        message: "A populated YAML document root must use a block mapping",
        remediation:
          "Replace the outer braces and separating commas with one top-level key: value pair per line.",
      };
    case "malformed":
      return { message: `Malformed inline ${kind}` };
    case "unclosed":
      return {
        message: `Unclosed inline ${kind}`,
        remediation: `Close the ${kind} on the line it starts on and quote any value that contains #, or write it as an indented block.`,
      };
    case "pair":
      return {
        message: "Key and value without braces in an inline list",
        remediation: "Write the pair as [{ key: value }], or quote the whole item to read it as a string.",
      };
    case "key":
      return {
        message: "Unsupported key in an inline mapping",
        remediation: "Quote the key, or write the mapping as an indented block.",
      };
    case "value":
      return {
        message: `Missing value in an inline ${kind}`,
        remediation:
          kind === "mapping"
            ? "Write each entry as key: value with a space after the colon, and null for an empty value."
            : "Write a value after the anchor, or null for an empty value.",
      };
  }
};
