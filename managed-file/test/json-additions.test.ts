import { expect, test } from "bun:test";
import { Effect } from "effect";
import { addToJson } from "../src/json-additions.ts";

const scripts = { check: "sh check.sh" };

test.each([
  {
    style: "four spaces and no final newline",
    text: '{\n    "name": "shop",\n    "scripts": {\n        "dev": "vite"\n    }\n}',
    next: { name: "shop", scripts: { dev: "vite", ...scripts }, tags: ["a", "b"] },
    content:
      '{\n    "name": "shop",\n    "scripts": {\n        "dev": "vite",\n        "check": "sh check.sh"\n    },\n    "tags": [\n        "a",\n        "b"\n    ]\n}',
    added: ['        "check": "sh check.sh"', '    "tags": [', '        "a",', '        "b"', "    ]"],
  },
  {
    style: "tabs and CRLF",
    text: '{\r\n\t"name": "shop"\r\n}\r\n',
    next: { name: "shop", scripts },
    content: '{\r\n\t"name": "shop",\r\n\t"scripts": {\r\n\t\t"check": "sh check.sh"\r\n\t}\r\n}\r\n',
    added: ['\t"scripts": {', '\t\t"check": "sh check.sh"', "\t}"],
  },
  {
    style: "a minified file",
    text: '{"token":"s3cret","list":[1],"last":true}',
    next: { token: "s3cret", list: [1, 2], last: true, scripts },
    content: '{"token":"s3cret","list":[1,2],"last":true,"scripts":{"check":"sh check.sh"}}',
    added: ["2", '"scripts":{"check":"sh check.sh"}'],
  },
  {
    style: "one-line containers and unusual spacing in an indented file",
    text: '{\n  "files": ["src"],\n  "engines": { "node": ">=22" },\n  "a" :  1,\n\n  "empty": {},\n  "none": []\n}\n',
    next: {
      files: ["src", "lib"],
      engines: { node: ">=22", os: { linux: ["x64", "arm64"] } },
      a: 1,
      empty: scripts,
      none: [1],
    },
    content:
      '{\n  "files": ["src", "lib"],\n  "engines": { "node": ">=22", "os": { "linux": ["x64", "arm64"] } },\n  "a" :  1,\n\n  "empty": {\n    "check": "sh check.sh"\n  },\n  "none": [\n    1\n  ]\n}\n',
    added: ['"lib"', '"os": { "linux": ["x64", "arm64"] }', '    "check": "sh check.sh"', "    1"],
  },
  {
    style: "an empty object",
    text: "{}\n",
    next: { scripts },
    content: '{\n  "scripts": {\n    "check": "sh check.sh"\n  }\n}\n',
    added: ['  "scripts": {', '    "check": "sh check.sh"', "  }"],
  },
])("adds to $style without changing the rest of the file", async ({ text, next, content, added }) => {
  expect(await Effect.runPromise(addToJson(text, next))).toEqual({ content, added: [...added] });
});

test.each([
  ["changes a value", '{"a":1}', { a: 2 }],
  ["drops a member", '{"a":1,"b":2}', { a: 1 }],
  ["changes an array item", '{"a":[1,2]}', { a: [3, 2, 1] }],
  ["starts from a number JavaScript cannot hold", '{"id":9007199254740993}', { id: 9007199254740992, b: 1 }],
])("refuses an edit that %s", async (_reason, text, next) => {
  expect((await Effect.runPromise(Effect.flip(addToJson(text, next))))._tag).toBe("ManagedFileError");
});
