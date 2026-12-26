import { describe, expect, test } from "bun:test";
import { Arbitrary, Effect, Result, Schema } from "effect";
import { configYamlSyntax, landofileSyntax, resolveDocumentEffect } from "../../src/config-write/document.ts";
import { setAtPath, unsetAtPath } from "../../src/config-write/dot-path";
import { prepareConfigEdit } from "../../src/config-write/prepare-edit";
import type { UnsupportedEditReason } from "../../src/config-write/unsupported-edit";
import { runSetVerb, runUnsetVerb } from "../../src/config-write/verbs";
import {
  type DocumentModel,
  type Entry,
  type ItemNode,
  type ListNode,
  type MapNode,
  type Node,
  type Path,
  type Scalar,
  documentModel,
} from "./yaml-document-model";
import { type RenderedDocument, renderDocument } from "./yaml-document-render";
import {
  type EditExpectation,
  type Operation,
  chooseOperation,
  cycleFor,
  expectationFor,
  operationChoice,
} from "./yaml-edit-oracle";
import { definitionCases, flowAndMergeCases } from "./yaml-reference-cases";

// Fixed seeds keep every run on the same cases; a failure prints its shrunk input and replay token.
const SEED = 2601;
const RUNS = 400;

const show = (text: string) => JSON.stringify(text);

const modes = [
  { file: "/.lando.yml", syntax: landofileSyntax("/.lando.yml"), configCommand: "lando app:config" },
  { file: "/config.yml", syntax: configYamlSyntax, configCommand: "lando config" },
] as const;

describe.each(modes)("$file", ({ file, syntax, configCommand }) => {
  const parse = (text: string) => resolveDocumentEffect(syntax.parse(text));

  const prepare = (input: {
    readonly source: string;
    readonly tree: Record<string, unknown>;
    readonly path: Path;
    readonly operation: "set" | "unset";
    readonly value?: unknown;
  }) =>
    prepareConfigEdit({
      source: input.source,
      key: "fixture",
      path: input.path,
      operation: input.operation,
      tree: input.tree,
      next:
        input.operation === "set"
          ? setAtPath(input.tree, input.path, input.value)
          : unsetAtPath(input.tree, input.path).next,
      syntax,
      file,
      configCommand,
    }).pipe(Effect.result);

  /** Parses rendered text and fails unless it means what the model says, so a generator bug cannot pass. */
  const parseRendered = (document: RenderedDocument) =>
    parse(document.text).pipe(
      Effect.mapError(
        (error) => `the model rendered unparseable text ${show(document.text)}: ${error.message}`,
      ),
      Effect.filterOrFail(
        (tree) => Bun.deepEquals(tree, document.value, true),
        (tree) => `the model rendered ${show(document.text)}, which parses to ${JSON.stringify(tree)}`,
      ),
    );

  const commentCount = (text: string, id: number) =>
    text.match(new RegExp(`# c${id}(?!\\d)`, "g"))?.length ?? 0;

  const verifiedEdit = (document: RenderedDocument, expected: EditExpectation) =>
    Effect.gen(function* () {
      const source = document.text;
      const tree = yield* parseRendered(document);
      const result = yield* prepare({ source, tree, ...expected });
      if (Result.isFailure(result))
        return yield* Effect.fail(`refused ${show(source)}: ${JSON.stringify(result.failure.issues)}`);
      const output = result.success;
      const context = `${show(source)} became ${show(output)}`;
      const parsed = yield* parse(output).pipe(
        Effect.mapError((error) => `${context}, which fails to parse: ${error.message}`),
      );
      if (!Bun.deepEquals(parsed, expected.expectedTree, true))
        return yield* Effect.fail(
          `${context}, which parses to ${JSON.stringify(parsed)}, not ${JSON.stringify(expected.expectedTree)}`,
        );
      const { start, end } = expected.span;
      const before = source.slice(0, start);
      const after = source.slice(end);
      if (
        !output.startsWith(before) ||
        !output.endsWith(after) ||
        output.length < before.length + after.length
      )
        return yield* Effect.fail(`${context}, changing bytes outside [${start}, ${end})`);
      for (let id = 0; id < document.commentCount; id += 1) {
        if (!expected.replacedComments.has(id) && commentCount(output, id) !== 1)
          return yield* Effect.fail(`${context}, keeping # c${id} ${commentCount(output, id)} times`);
      }
      // A file without any line break has no line-ending style to keep.
      const lineEndings = document.crlf ? /\r(?!\n)|(?<!\r)\n/ : /\r/;
      if (/\n/.test(source) && lineEndings.test(output))
        return yield* Effect.fail(`${context}, mixing line endings`);
      // Removing an unterminated last entry after a blank line leaves that blank line as the file's last line.
      const keptBlankLine = expected.operation === "unset" && end === source.length && /\n$/.test(before);
      if (output !== "" && /\n$/.test(output) !== (document.finalNewline || keptBlankLine))
        return yield* Effect.fail(`${context}, changing the final newline`);
      return output;
    });

  const supportedEdit = ({
    document,
    operation,
  }: {
    readonly document: RenderedDocument;
    readonly operation: Operation;
  }) => verifiedEdit(document, expectationFor(document, operation)).pipe(Effect.as(true));

  const choices = Arbitrary.all({ document: documentModel, choice: operationChoice });
  const edits = choices.pipe(
    Arbitrary.map(({ document: model, choice }) => {
      const document = renderDocument(model);
      return { document, operation: chooseOperation(document, choice) };
    }),
  );

  test("a supported edit changes only its model-authorized bytes and keeps every other comment", async () => {
    // Given documents and edits drawn from the model
    // When each edit is prepared
    const result = await Effect.runPromise(
      Arbitrary.checkEffect(edits, supportedEdit, { seed: SEED, runs: RUNS }),
    );
    // Then it reparses to the model's tree with only the authorized span rewritten
    expect(result._tag, Arbitrary.formatCheckFailure(result) ?? result._tag).toBe("Passed");
    expect(result).toMatchObject({ runs: RUNS, discards: 0 });
  });

  test("two edits retain the model's meaning and comment boundaries through empty containers", async () => {
    const coverage = { map: 0, list: 0, compact: 0, emptyMap: 0, emptyList: 0 };
    const result = await Effect.runPromise(
      Arbitrary.checkEffect(
        choices,
        ({ document: model, choice }) =>
          Effect.gen(function* () {
            const document = renderDocument(model);
            for (const { node } of document.located.values()) {
              if (node.kind === "map" && node.fields.length === 0) coverage.emptyMap += 1;
              if (node.kind === "list" && node.items.length === 0) coverage.emptyList += 1;
            }
            const cycle = cycleFor(document, choice.index);
            if (cycle.kind === "map") coverage.map += 1;
            if (cycle.kind === "list") coverage.list += 1;
            if (cycle.compact) coverage.compact += 1;
            const first = yield* verifiedEdit(document, cycle.first);
            // The first edit changed only this span. Its replacement is the second edit's allowed span.
            const span = {
              start: cycle.first.span.start,
              end: first.length - (document.text.length - cycle.first.span.end),
            };
            yield* verifiedEdit(
              {
                ...document,
                text: first,
                value: cycle.first.expectedTree,
                finalNewline: /\n$/.test(first),
              },
              { ...cycle.second, span },
            );
            return true;
          }),
        { seed: SEED + 1, runs: RUNS },
      ),
    );
    expect(result._tag, Arbitrary.formatCheckFailure(result) ?? result._tag).toBe("Passed");
    expect(result).toMatchObject({ runs: RUNS, discards: 0 });
    for (const [name, count] of Object.entries(coverage)) expect(count, name).toBeGreaterThan(0);
  });

  const scalar = (value: Scalar): Extract<Node, { kind: "scalar" }> => ({ kind: "scalar", value });
  const field = <N extends Node>(node: N, lead: ReadonlyArray<"blank" | "comment"> = []): Entry<N> => ({
    lead,
    comment: false,
    node,
  });
  const mapping = (fields: ReadonlyArray<Entry<Node>>, trailing = 0): MapNode => ({
    kind: "map",
    fields,
    trailing,
  });
  const list = (items: ReadonlyArray<Entry<ItemNode>>): ListNode => ({
    kind: "list",
    pad: 0,
    items,
    trailing: 0,
  });
  const lf = (root: MapNode): DocumentModel => ({ root, crlf: false, finalNewline: true });

  test.each<{ readonly name: string; readonly document: DocumentModel; readonly operation: Operation }>([
    {
      name: "a field added to an empty mapping keeps its trailing and sibling comments",
      document: lf(mapping([field(mapping([], 1)), field(scalar(42), ["blank", "comment"])])),
      operation: { tag: "add-field", map: ["k0"], value: 7 },
    },
    {
      name: "a field added to an empty compact mapping keeps the item's trailing comment",
      document: lf(mapping([field(list([field(mapping([], 1)), field(scalar(42), ["comment"])]))])),
      operation: { tag: "add-field", map: ["k0", 0], value: 7 },
    },
    {
      // k0:\n  k0: w2\n  # c0\n  +  added
      name: "a field added after a nested mapping leaves that mapping's trailing comment inside it",
      document: lf(mapping([field(mapping([field(scalar("w2"))], 1))])),
      operation: { tag: "add-field", map: [], value: 7 },
    },
    {
      // k0:\n  - k0: w1\n    # c0\n  +  k0[+]
      name: "an entry appended after a list item leaves the item's trailing comment inside it",
      document: lf(mapping([field(list([field(mapping([field(scalar("w1"))], 1))]))])),
      operation: { tag: "append", list: ["k0"], value: 7 },
    },
    {
      // k0:\n  - |\n    d1\n  - k0: 7\n    # c0\n    k1: 42\n  -  k0[1].k0
      name: "a first field unset after a block scalar item keeps the next field's leading comment out of the scalar",
      document: lf(
        mapping([
          field(
            list([
              field({ kind: "block", chomp: "|", lines: ["d1"] }),
              field(mapping([field(scalar(7)), field(scalar(42), ["comment"])])),
            ]),
          ),
        ]),
      ),
      operation: { tag: "unset-field", path: ["k0", 1, "k0"] },
    },
  ])("$name", async ({ document, operation }) => {
    // Given a document and an edit from the model
    // When the edit is prepared
    const result = await Effect.runPromise(
      supportedEdit({ document: renderDocument(document), operation }).pipe(Effect.result),
    );
    // Then it meets every property of a supported edit
    expect(Result.isFailure(result) ? result.failure : undefined).toBeUndefined();
  });

  /** Root-level fields that put syntax the editor must not splice on the edited path. */
  const UNSUPPORTED: Record<
    string,
    {
      readonly lines: ReadonlyArray<string>;
      readonly path: Path;
      readonly reason: UnsupportedEditReason;
    }
  > = {
    "nested flow list": {
      lines: ["pz: [[{ q: p1 }], p2]"],
      path: ["pz", 0, 0, "q"],
      reason: "flow-collection",
    },
    anchor: { lines: ["pz: &anc", "  q: w1"], path: ["pz", "q"], reason: "anchor-or-alias" },
    alias: { lines: ["pa: &anc w1", "pz: *anc"], path: ["pz"], reason: "anchor-or-alias" },
    tag: { lines: ["pz: !override", "  q: w1"], path: ["pz", "q"], reason: "tag-or-merge-key" },
  };

  const unsupportedEdits = Arbitrary.all({
    document: documentModel,
    construct: Arbitrary.schema(
      Schema.Literals(Object.keys(UNSUPPORTED).filter((key) => key !== "tag" || file === "/.lando.yml")),
    ),
  });

  const refusedEdit = ({
    document: model,
    construct,
  }: {
    readonly document: DocumentModel;
    readonly construct: string;
  }) =>
    Effect.gen(function* () {
      const document = renderDocument(model);
      const unsupported = UNSUPPORTED[construct];
      if (unsupported === undefined) return yield* Effect.fail(`no construct ${construct}`);
      const { lines, path, reason } = unsupported;
      const ending = document.crlf ? "\r\n" : "\n";
      const source = `${document.text}${document.finalNewline ? "" : ending}${lines.join(ending)}${document.finalNewline ? ending : ""}`;
      const tree = yield* parse(source).pipe(
        Effect.mapError((error) => `${show(source)} fails to parse: ${error.message}`),
      );
      const result = yield* prepare({ source, tree, path, operation: "set", value: "w2" });
      if (Result.isSuccess(result))
        return yield* Effect.fail(`${show(source)} accepted the edit as ${show(result.success)}`);
      const reasons = result.failure.issues.map((issue) => issue.reason);
      if (reasons.length !== 1 || reasons[0] !== reason)
        return yield* Effect.fail(`${show(source)} refused with ${JSON.stringify(reasons)}, not ${reason}`);
      return true;
    });

  test("an edit through unsupported syntax refuses with its reason code", async () => {
    // Given documents carrying flow lists, anchors, aliases, or tags
    // When an edit addresses them
    const result = await Effect.runPromise(
      Arbitrary.checkEffect(unsupportedEdits, refusedEdit, { seed: SEED, runs: RUNS / 4 }),
    );
    // Then the editor refuses with the construct's reason code
    expect(result._tag, Arbitrary.formatCheckFailure(result) ?? result._tag).toBe("Passed");
    expect(result).toMatchObject({ runs: RUNS / 4, discards: 0 });
  });

  test("flow item edits and merge overrides preserve every byte outside their splice and every comment", async () => {
    const result = await Effect.runPromise(
      Arbitrary.checkEffect(
        flowAndMergeCases,
        ({ document, expected }) => verifiedEdit(document, expected).pipe(Effect.as(true)),
        { seed: SEED + 2, runs: RUNS },
      ),
    );
    expect(result._tag, Arbitrary.formatCheckFailure(result) ?? result._tag).toBe("Passed");
  });

  test("definition edits change alias chains and unshadowed merge values with exactly one source splice", async () => {
    const result = await Effect.runPromise(
      Arbitrary.checkEffect(
        definitionCases,
        ({ word, operation, ending, override }) =>
          Effect.gen(function* () {
            const line = `  color: ${word}${ending}`;
            const source = [
              "base: &base # defaults",
              "  fixed: yes",
              `  color: ${word}`,
              "copy: &copy *base",
              "last: *copy",
              "web:",
              "  <<: *copy",
              ...(override ? ["  color: custom"] : []),
              "",
            ].join(ending);
            let written = "";
            const input = {
              file,
              configCommand,
              syntax,
              readText: Effect.succeed(source),
              key: "base.color",
              dryRun: false,
              decode: () => Result.succeed(true),
              writeText: (_file: string, text: string) =>
                Effect.sync(() => {
                  written = text;
                }),
            };
            const receipt = yield* operation === "set"
              ? runSetVerb({ ...input, raw: "yellow" })
              : runUnsetVerb(input);
            const expected = source.replace(line, operation === "set" ? `  color: yellow${ending}` : "");
            if (
              written !== expected ||
              !Bun.deepEquals(receipt.affectedPaths, [
                "base.color",
                "copy.color",
                "last.color",
                ...(override ? [] : ["web.color"]),
              ])
            )
              return yield* Effect.fail({ written, receipt, expected });
            return true;
          }),
        { seed: SEED + 3, runs: RUNS },
      ),
    );
    expect(result._tag, Arbitrary.formatCheckFailure(result) ?? result._tag).toBe("Passed");
  });
});
