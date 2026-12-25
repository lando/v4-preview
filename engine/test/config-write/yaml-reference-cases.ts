import { Arbitrary, Schema } from "effect";
import type { RenderedDocument } from "./yaml-document-render";
import type { EditExpectation } from "./yaml-edit-oracle";

export const definitionCases = Arbitrary.all({
  word: Arbitrary.schema(Schema.Literals(["blue", "green", "rose"])),
  operation: Arbitrary.schema(Schema.Literals(["set", "unset"])),
  ending: Arbitrary.schema(Schema.Literals(["\n", "\r\n"])),
  override: Arbitrary.schema(Schema.Boolean),
});

/** The renderer records the item span as it prints it, independently of the reader's offsets. */
export const flowAndMergeCases = Arbitrary.all({
  items: Arbitrary.array(Arbitrary.schema(Schema.Literals(["one", "a,b", "three"])), {
    minLength: 1,
    maxLength: 5,
  }),
  choice: Arbitrary.schema(Schema.Literals(["set", "unset", "override"])),
  index: Arbitrary.schema(Schema.Literals([0, 1, 2, 3, 4])),
  pad: Arbitrary.schema(Schema.Literals(["", " ", "  "])),
  ending: Arbitrary.schema(Schema.Literals(["\n", "\r\n"])),
  comma: Arbitrary.schema(Schema.Literals(["", ","])),
}).pipe(
  Arbitrary.map(
    ({
      items,
      choice,
      index,
      pad,
      ending,
      comma,
    }): { document: RenderedDocument; expected: EditExpectation } => {
      const at = index % items.length;
      const base = { color: "blue" };
      const header = ["base: &base", "  color: blue # c0", "web:", "  <<: *base # c1", ""].join(ending);
      const tokens = items.map((item) => JSON.stringify(item));
      const separator = `,${pad}`;
      const prefix = `${header}list: # c2${ending}  [`;
      const text = `${prefix}${tokens.join(separator)}${comma}] # c3${ending}`;
      const document = {
        text,
        value: { base, web: base, list: items },
        crlf: ending === "\r\n",
        finalNewline: true,
        located: new Map(),
        commentCount: 4,
      };
      const replacedComments = new Set<number>();
      if (choice === "override")
        return {
          document,
          expected: {
            operation: "set",
            path: ["web", "color"],
            value: "green",
            expectedTree: { base, web: { color: "green" }, list: items },
            span: { start: header.length, end: header.length },
            replacedComments,
          },
        };
      const tokenStart =
        prefix.length + tokens.slice(0, at).reduce((n, token) => n + token.length + separator.length, 0);
      const tokenEnd = tokenStart + (tokens[at]?.length ?? 0);
      const last = at === items.length - 1;
      const start = tokenStart - (choice === "unset" && last && at ? separator.length : 0);
      const end = tokenEnd + (choice === "unset" ? (!last ? separator.length : !at ? comma.length : 0) : 0);
      const list =
        choice === "unset" ? items.filter((_, i) => i !== at) : items.map((v, i) => (i === at ? "new" : v));
      return {
        document,
        expected: {
          operation: choice,
          path: ["list", at],
          value: "new",
          expectedTree: { base, web: base, list },
          span: { start, end },
          replacedComments,
        },
      };
    },
  ),
);
