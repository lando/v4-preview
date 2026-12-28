import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import * as sdkSchema from "@lando/sdk/schema";
import ts from "@typescript/typescript6";
import { Schema } from "effect";

const appModule = new URL("../../src/app/index.ts", import.meta.url).pathname;
const source = ts.createSourceFile(appModule, readFileSync(appModule, "utf8"), ts.ScriptTarget.Latest, true);
const interfaces = source.statements.filter(ts.isInterfaceDeclaration);

// Members of `App` that hold data rather than an operation or a group of operations.
const dataMembers: ReadonlySet<string> = new Set(["[AppBrand]", "id", "ref", "root", "plan"]);

const successName = (type: ts.TypeNode): string => {
  if (ts.isTypeReferenceNode(type) && type.typeName.getText() === "ReadonlyArray") {
    const [item] = type.typeArguments ?? [];
    if (item !== undefined) return successName(item);
  }
  return type.getText();
};

// Whatever this walk cannot follow is returned as written, which is never a published name, so the test fails.
const operationResults = (type: ts.TypeNode): ReadonlyArray<string> => {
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
  if (ts.isTypeLiteralNode(type)) return type.members.flatMap(memberResults);
  return ts.isTypeReferenceNode(type) ? interfaceResults(type.typeName.getText()) : [type.getText()];
};

const memberResults = (member: ts.TypeElement): ReadonlyArray<string> =>
  ts.isPropertySignature(member) && member.type !== undefined
    ? operationResults(member.type)
    : [member.getText()];

const interfaceResults = (name: string, data: ReadonlySet<string> = new Set()): ReadonlyArray<string> => {
  const declarations = interfaces.filter((entry) => entry.name.text === name);
  if (declarations.length === 0) return [`unresolved type ${name}`];
  return declarations.flatMap((entry) => [
    ...(entry.heritageClauses ?? []).map((clause) => `${name} ${clause.getText()}`),
    ...entry.members.filter((member) => !data.has(member.name?.getText() ?? "")).flatMap(memberResults),
  ]);
};

test("every app operation result and storage reset contract is a published schema", () => {
  const handleResults = interfaceResults("App", dataMembers);
  const exported = Object.entries(sdkSchema)
    .filter(([name, value]) => /AppResult$|^StorageReset/.test(name) && Schema.isSchema(value))
    .map(([name]) => name);
  const published: ReadonlySet<string> = new Set(sdkSchema.JSON_SCHEMA_NAMES);

  expect([...new Set([...handleResults, ...exported])].filter((name) => !published.has(name))).toEqual([]);
});
