import { GuidePropError } from "./diagnostic.ts";
import { type MdxNode, lineOf } from "./mdx.ts";

export const MATCHER_OPERATORS = ["regex", "schema", "anyOf", "not"];

// A command result admits partial object matches, but its two streams are strings.
// Negation and alternatives still compare against the same value.
export const checkCommandMatchers = (expect: unknown, node: MdxNode, sourcePath: string): void => {
  const visit = (value: unknown, stream?: "stdout" | "stderr"): void => {
    if (typeof value !== "object" || value === null || Array.isArray(value)) return;
    const entries = Object.entries(value);
    if (stream !== undefined) {
      const unknown = entries.find(([key]) => !MATCHER_OPERATORS.includes(key));
      if (unknown || entries.length === 0) {
        throw new GuidePropError({
          code: "guide.verify.matcher",
          message: `Unknown ${stream} matcher ${unknown?.[0] ?? "{}"}.`,
          sourcePath,
          line: lineOf(node),
          column: node.position?.start?.column ?? 1,
          component: "Verify",
          prop: "expect",
          issues: [{ path: ["expect", stream] }],
          remediation: `Use a string or a supported matcher: ${MATCHER_OPERATORS.join(", ")}.`,
        });
      }
    }
    for (const [key, operand] of entries) {
      if (key === "not") visit(operand, stream);
      else if (key === "anyOf" && Array.isArray(operand)) {
        for (const item of operand) visit(item, stream);
      } else if (key === "stdout" || key === "stderr") visit(operand, key);
    }
  };
  visit(expect);
};
