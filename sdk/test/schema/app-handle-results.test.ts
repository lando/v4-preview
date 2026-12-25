import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import * as sdkSchema from "@lando/sdk/schema";
import ts from "@typescript/typescript6";
import { Schema } from "effect";

const appModule = new URL("../../src/app/index.ts", import.meta.url).pathname;
const source = ts.createSourceFile(appModule, readFileSync(appModule, "utf8"), ts.ScriptTarget.Latest, true);
const interfaces = new Map(
  source.statements.filter(ts.isInterfaceDeclaration).map((entry) => [entry.name.text, entry.members]),
);

const successName = (type: ts.TypeNode): string => {
  if (ts.isTypeReferenceNode(type) && type.typeName.getText() === "ReadonlyArray") {
    const [item] = type.typeArguments ?? [];
    if (item !== undefined) return successName(item);
  }
  return type.getText();
};

// Anything other than a named schema is returned as written, so an inline or union result fails the test.
const operationResults = (type: ts.TypeNode | undefined): ReadonlyArray<string> => {
  if (type === undefined) return [];
  if (ts.isFunctionTypeNode(type)) {
    const returned = type.type;
    if (ts.isTypeReferenceNode(returned)) {
      const owner = returned.typeName.getText();
      // A stream delivers items, not an operation result.
      if (owner === "Stream.Stream") return [];
      const [success] = returned.typeArguments ?? [];
      if (owner === "Effect.Effect" && success !== undefined) return [successName(success)];
    }
    return [returned.getText()];
  }
  const members = ts.isTypeLiteralNode(type)
    ? type.members
    : ts.isTypeReferenceNode(type)
      ? interfaces.get(type.typeName.getText())
      : undefined;
  return (members ?? []).flatMap((member) =>
    ts.isPropertySignature(member) ? operationResults(member.type) : [member.getText()],
  );
};

test("every app operation result and storage reset contract is a published schema", () => {
  const handle = interfaces.get("App");
  if (handle === undefined) throw new Error("Missing App interface");
  const handleResults = handle.flatMap((member) =>
    ts.isPropertySignature(member) ? operationResults(member.type) : [member.getText()],
  );
  const exported = Object.entries(sdkSchema)
    .filter(([name, value]) => /AppResult$|^StorageReset/.test(name) && Schema.isSchema(value))
    .map(([name]) => name);
  const published: ReadonlySet<string> = new Set(sdkSchema.JSON_SCHEMA_NAMES);

  expect([...new Set([...handleResults, ...exported])].filter((name) => !published.has(name))).toEqual([]);
});
