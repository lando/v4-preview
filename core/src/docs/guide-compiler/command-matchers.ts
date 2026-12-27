import * as eventSchemas from "@lando/sdk/events";
import { publicSchemaRegistry } from "@lando/sdk/schema";
import { Schema } from "effect";
import { GuidePropError } from "./diagnostic.ts";
import { type MdxNode, lineOf } from "./mdx.ts";

export const MATCHER_OPERATORS = ["regex", "schema", "anyOf", "not"];
const schemas: Readonly<Record<string, unknown>> = { ...eventSchemas, ...publicSchemaRegistry };

// A command compares { stdout, stderr }. Negation and alternatives keep the same target.
export const checkCommandMatchers = (expect: unknown, node: MdxNode, sourcePath: string): void => {
  const invalid = (path: (string | number)[], message: string) =>
    new GuidePropError({
      code: "guide.verify.matcher",
      message,
      sourcePath,
      line: lineOf(node),
      column: node.position?.start?.column ?? 1,
      component: "Verify",
      prop: "expect",
      issues: [{ path }],
      remediation: `Match stdout or stderr with a string or a supported matcher: ${MATCHER_OPERATORS.join(", ")}.`,
    });

  const visit = (value: unknown, path: (string | number)[], stream?: "stdout" | "stderr"): void => {
    if (stream && typeof value === "string") return;
    if (typeof value !== "object" || value === null || Array.isArray(value))
      throw invalid(path, `Invalid ${stream ?? "command result"} matcher.`);
    const entries = Object.entries(value);
    if (!entries.length) throw invalid(path, "Empty command matcher.");
    const hasOperator = entries.some(([key]) => MATCHER_OPERATORS.includes(key));
    for (const [key, operand] of entries) {
      const at = [...path, key];
      if (!stream && (key === "stdout" || key === "stderr")) {
        if (hasOperator) throw invalid(at, "Cannot mix command output fields with matcher operators.");
        visit(operand, at, key);
      } else if (key === "not") visit(operand, at, stream);
      else if (key === "anyOf") {
        if (!Array.isArray(operand) || !operand.length) throw invalid(at, "anyOf requires a nonempty array.");
        for (const [index, item] of operand.entries()) visit(item, [...at, index], stream);
      } else if (key === "regex") {
        if (!stream) throw invalid(at, "Apply regex to stdout or stderr.");
        if (typeof operand !== "string") throw invalid(at, "regex requires a string.");
        try {
          new RegExp(operand);
        } catch {
          throw invalid(at, "Invalid regular expression.");
        }
      } else if (key === "schema") {
        if (
          typeof operand !== "string" ||
          !Object.hasOwn(schemas, operand) ||
          !Schema.isSchema(schemas[operand])
        )
          throw invalid(at, "schema requires a published schema name.");
      } else throw invalid(at, `Unknown ${stream ?? "command result"} matcher ${key}.`);
    }
  };
  if (expect !== undefined) visit(expect, ["expect"]);
};
