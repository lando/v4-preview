import { expect, test } from "bun:test";
import { override, parseLandofile, reset } from "@lando/sdk/landofile";
import { Effect } from "effect";

test.each([
  ["value: [\"echo # hi\", 'it''s # literal'] # tail", { value: ["echo # hi", "it's # literal"] }],
  [
    'value:\n  - "echo # hi" # tail\n  - item: "more # text" # tail',
    { value: ["echo # hi", { item: "more # text" }] },
  ],
  ['"quoted # key": ["escaped \\" # quote"] # tail', { "quoted # key": ['escaped " # quote'] }],
  ["value: it's fine # tail", { value: "it's fine" }],
  ["value: word\u00a0#42 # tail", { value: "word\u00a0#42" }],
  ["value: word\u3000#42 # tail", { value: "word\u3000#42" }],
  ["value: sh -c 'echo # hi'", { value: "sh -c 'echo" }],
  ['value: &text "echo # hi" # tail\ncopy: *text', { value: "echo # hi", copy: "echo # hi" }],
  ["value: ${HOME}\nescaped: $${HOME}", { value: "${HOME}", escaped: "$${HOME}" }],
  ['value: !override ["echo # hi"] # tail', { value: override(["echo # hi"]) }],
  ['value: {key: "echo # hi"} # tail', { value: { key: "echo # hi" } }],
  ["value: {key: 'it''s # literal'} # tail", { value: { key: "it's # literal" } }],
  ['value: {key: "escaped \\" # quote"} # tail', { value: { key: 'escaped " # quote' } }],
  ['value:\n  - {key: "echo # hi"} # tail', { value: [{ key: "echo # hi" }] }],
  ['value: !override {key: "echo # hi"} # tail', { value: override({ key: "echo # hi" }) }],
  ['value: !reset "discard # hi" # tail', { value: reset() }],
  ['value: |\n  # literal comment\n  "quoted # text"\n', { value: '# literal comment\n"quoted # text"\n' }],
] as const)("preserves native YAML lexical integrity: %s", async (content, expected) => {
  // Given / When
  const parsed = await Effect.runPromise(parseLandofile({ file: ".lando.yml", cwd: "/tmp", content }));
  // Then
  expect(parsed).toEqual(expected);
});
