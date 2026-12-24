import { describe, expect, test } from "bun:test";
import { emitLandofileYaml, parseLandofile, readLandofileLayout } from "@lando/sdk/landofile";
import type { LandofileLayoutEntry } from "@lando/sdk/schema";
import { Arbitrary, Effect, Schema } from "effect";
import { parse as parseYaml } from "yaml";
import { checkProperty } from "../../../test/property.ts";

const read = (content: string) =>
  Effect.runSync(parseLandofile({ file: ".lando.yml", content, cwd: "/app" }));

test("authored keys lead in their order and added keys fill in around them", () => {
  const value = {
    name: "orchard",
    primary: "web",
    recipe: { id: "lamp", options: { webroot: "web", php: "8.3" } },
    runtime: 4,
    variants: [{ when: "x", config: {} }],
    services: {
      web: { type: "php", ports: ["80"], depends_on: { zed: {}, alpha: {} }, api: 4, build: { app: ["x"] } },
    },
    tooling: { run: { cmd: "x", flags: { zed: { boolean: true }, alpha: { boolean: true } } } },
    events: { "post-start": ["one"] },
  };
  const layout: LandofileLayoutEntry[] = [
    { path: ["recipe", "options", "webroot"], above: ["# carried, so it does not lead"] },
    { path: ["services", "web", "ports", 0], inline: "# http" },
    { path: [], above: ["# Header"] },
    { path: ["recipe"] },
    { path: ["name"] },
    { path: ["tooling"], above: ["", "# Commands"] },
    { path: ["tooling", "run"] },
    { path: ["tooling", "run", "flags"] },
    { path: ["tooling", "run", "flags", "alpha"], above: ["# order means something here"] },
    { path: ["services"], below: ["# cache:"] },
    { path: ["services", "web"] },
    { path: ["services", "web", "type"] },
    { path: ["services", "web", "depends_on"] },
    { path: ["services", "web", "depends_on", "alpha"] },
  ];
  expect(emitLandofileYaml(value, { sortKeys: true, compactLists: true, layout })).toBe(`# Header

primary: web
runtime: 4
recipe:
  id: lamp
  options:
    php: "8.3"
    # carried, so it does not lead
    webroot: web
name: orchard

# Commands
tooling:
  run:
    cmd: x
    flags:
      zed:
        boolean: true
      # order means something here
      alpha:
        boolean: true
services:
  web:
    type: php
    api: 4
    depends_on:
      zed: {}
      alpha: {}
    build:
      app: [x]
    ports:
      - "80" # http
  # cache:

events:
  post-start: [one]

# Edit the recipe options above to switch these entries on or off at the next start.
# Matching entries override the settings above them.
variants:
  - when: x
    config: {}
`);
});

test("no generated layout changes a value or the order of an ordered map", () => {
  const value = {
    name: "app",
    services: {
      web: {
        type: "php",
        command: "a\nb\n",
        depends_on: { zed: { condition: "service_started" }, alpha: {}, mid: {} },
        ports: ["80", "443"],
        volumes: [{ type: "bind", source: "a" }],
        labels: {},
      },
    },
    tooling: { run: { cmds: ["one", { cmd: "two", service: "web" }], args: { second: {}, first: {} } } },
  };
  const paths: (string | number)[][] = [[]];
  const visit = (node: unknown, path: (string | number)[]): void => {
    if (typeof node !== "object" || node === null) return;
    for (const [key, child] of Object.entries(node)) {
      const next = [...path, Array.isArray(node) ? Number(key) : key];
      paths.push(next);
      visit(child, next);
    }
  };
  visit(value, []);
  const lines = Arbitrary.array(Arbitrary.schema(Schema.Literals(["# a: b", "", "#- x", "# {{ y }}"])), {
    maxLength: 3,
  });
  return checkProperty(
    Arbitrary.array(
      Arbitrary.all([
        Arbitrary.schema(Schema.Literals(paths.map((_, index) => index))),
        lines,
        Arbitrary.schema(Schema.Literals(["", "# inline: 'x"])),
        lines,
      ]),
      { maxLength: 30 },
    ),
    { seed: 4095, runs: 300 },
    (rows) => {
      const layout = rows.map(([index, above, inline, below]) => ({
        path: paths[index] ?? [],
        above,
        below,
        ...(inline === "" ? {} : { inline }),
      }));
      const write = (written: LandofileLayoutEntry[]) =>
        emitLandofileYaml(value, { sortKeys: true, compactLists: true, blockText: true, layout: written });
      const text = write(layout);
      expect(write(readLandofileLayout(text))).toBe(text);
      const parsed = read(text);
      expect(parsed).toStrictEqual(value);
      const orders = (root: typeof value) => [
        Object.keys(root.services.web.depends_on),
        Object.keys(root.tooling.run.args),
      ];
      // Safe: strict equality above gives the parsed tree this shape.
      expect(orders(parsed as typeof value)).toEqual(orders(value));
      const comments = layout.flatMap(({ above, below }) => [...above, ...below]).filter(Boolean);
      // The document has no line of its own, so its inline comments share one.
      const hasDocumentInline = rows.some(([index, , inline]) => index === 0 && inline !== "");
      expect(text.split("\n").filter((line) => line.trim().startsWith("#"))).toHaveLength(
        comments.length + (hasDocumentInline ? 1 : 0),
      );
      for (const [, , inline] of rows) expect(text).toContain(inline);
      return undefined;
    },
  );
});

describe("block text", () => {
  const emit = (text: string) =>
    emitLandofileYaml({ a: { run: text }, list: [text, { run: text }] }, { blockText: true });

  test("generated text reads back unchanged in both YAML readers", () => {
    const piece = Arbitrary.schema(
      Schema.Literals([
        "\n",
        "\n",
        "\n\n",
        " ",
        "   ",
        "\t",
        "echo",
        "# x",
        "- y",
        "k: v",
        "|",
        "'",
        '"',
        "\\",
        "é",
        "🍎",
        "---",
        "...",
        "\r",
        "\u0085",
        "\u2028",
        "\ufeff",
        "\u0007",
        "{{ env.X }}",
      ]),
    );
    return checkProperty(
      Arbitrary.array(piece, { minLength: 2, maxLength: 9 }),
      { seed: 4096, runs: 3000 },
      (pieces) => {
        const text = pieces.join("");
        const expected = { a: { run: text }, list: [text, { run: text }] };
        expect(read(emit(text))).toStrictEqual(expected);
        expect(parseYaml(emit(text))).toStrictEqual(expected);
        return undefined;
      },
    );
  });

  test("scripts use a block, and text a block cannot hold stays quoted", () => {
    expect(emit("set -e\n\n  indented # x\n")).toContain(
      "  run: |\n    set -e\n\n      indented # x\nlist:\n  - |\n    set -e\n",
    );
    expect(emit("a\nb")).toContain("run: |-\n    a\n    b\n");
    for (const text of ["\na", " a\nb", "\ta\nb", "a\n  \nb", "a\n\n", "a\r\nb", "a\n\u2028b", "a\n\u0085b"])
      expect(emit(text)).toContain('  run: "');
  });
});

test("refuses a comment that could become YAML, without repeating it", () => {
  for (const comment of [
    "secret: x",
    "# ok\nsecret: x",
    "# ok\rsecret: x",
    "# secret\u2028x",
    "# secret\u0007",
  ])
    for (const entry of [{ above: [comment] }, { inline: comment }, { below: [comment] }]) {
      const emit = () => emitLandofileYaml({ name: "app" }, { layout: [{ path: ["name"], ...entry }] });
      expect(emit).toThrow(expect.objectContaining({ _tag: "LandofileEmitError" }));
      expect(emit).toThrow(expect.objectContaining({ message: expect.not.stringContaining("secret") }));
    }
});
