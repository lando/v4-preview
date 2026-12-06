import type { ExpressionNode } from "@lando/sdk/expressions";

// Allocate at each call site: the snapshot budget treats aliased nodes as cycles.
export const lit = (value: string | number | boolean | null) =>
  ({ kind: "Literal", value }) satisfies ExpressionNode;

export const arr = (...elements: ExpressionNode[]) =>
  ({ kind: "ArrayLiteral", elements }) satisfies ExpressionNode;

export const obj = (entries: ReadonlyArray<readonly [string, ExpressionNode]>) =>
  ({
    kind: "ObjectLiteral",
    entries: entries.map(([key, value]) => ({ key, value })),
  }) satisfies ExpressionNode;

export const cond = (test: ExpressionNode, consequent: ExpressionNode, alternate: ExpressionNode) =>
  ({ kind: "Conditional", test, consequent, alternate }) satisfies ExpressionNode;

export const call = (callee: string, ...args: ExpressionNode[]) =>
  ({ kind: "Call", callee, args }) satisfies ExpressionNode;

export const defaultRoute = () =>
  obj([
    ["hostname", lit("{{ app.name }}.{{ proxy.defaultDomain }}")],
    ["scheme", lit("both")],
  ]);

export const toolNode = (
  service: string,
  description: string,
  cmds: string | ReadonlyArray<string | ExpressionNode>,
) =>
  obj([
    ["service", lit(service)],
    ["description", lit(description)],
    [
      "cmds",
      arr(
        ...(typeof cmds === "string" ? [cmds] : cmds).map((cmd) =>
          typeof cmd === "string" ? lit(cmd) : cmd,
        ),
      ),
    ],
  ]);

const base64 = (value: string): string => {
  const bytes = new TextEncoder().encode(value);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
};

/**
 * Carry a string value as an inert historical literal payload. The reserved
 * Literal payload is decoded by the SDK snapshot renderers before compilation,
 * preserving authored intent. Ordinary b64decode calls remain data.
 * This cold-path module cannot import the Effect-bearing SDK recipes barrel.
 *
 * The readable source string stays in its own module; only its serialized form
 * is encoded. A fresh node is returned per call because the snapshot input
 * budget treats a repeated object reference as a cycle.
 */
export const encodedStringNode = (value: string): ExpressionNode =>
  lit(`lando:authoring:base64:${base64(value)}`);
