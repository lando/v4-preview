import { expect, test } from "bun:test";
import { resolve } from "node:path";
import { getEditorJsonSchema, renamedConfigKey } from "@lando/sdk/schema";
import ts from "@typescript/typescript6";
import { Predicate } from "effect";
import { ALL_PACKAGE_SOURCE_ROOTS } from "../../../scripts/boundary/workspace-roots.ts";

const repoRoot = resolve(import.meta.dir, "../../..");

/** Plan fields, events, and output fields that start like a setting, and a key a guide shows Lando refusing. */
const OTHER_NAMES = new Set([
  "hostProxy.runLando.availability",
  "notify.desktop",
  "renderer.capabilities.notifications",
  "router.apply-routes",
  "router.id",
  "tooling.build.vars.D.default",
]);
/** Expressions read these from a service, beside its settings. */
const EXPRESSION_FIELD = /^services\.[^.]+\.(?:connectionUrl|hostname|url)$/u;

type Node = Readonly<Record<string, unknown>> | true;
interface Place {
  readonly root: Node;
  readonly node: Node;
}

const isNode = (value: unknown): value is Node => value === true || Predicate.isObject(value);
const child = (value: unknown, key: string): unknown =>
  Predicate.hasProperty(value, key) ? value[key] : undefined;

/** `place` and every schema it can stand for through references and unions. */
const alternatives = ({ root, node }: Place): readonly Place[] => {
  if (node === true) return [{ root, node }];
  const target = Predicate.isString(node.$ref)
    ? node.$ref.replace("#/", "").split("/").reduce<unknown>(child, root)
    : undefined;
  const nested = [target, ...["anyOf", "oneOf", "allOf"].flatMap((key) => Object.values(node[key] ?? {}))];
  return [{ root, node }, ...nested.filter(isNode).flatMap((next) => alternatives({ root, node: next }))];
};

/** Every place `key` leads to. `*` and `<name>` stand for any key or list entry. */
const step = (place: Place, key: string): readonly Place[] => {
  const any = /^(?:\*|<[\w-]+>)$/u.test(key);
  return alternatives(place).flatMap(({ root, node }) => {
    if (node === true) return [{ root, node }];
    const own = child(node.properties, key);
    const found =
      own !== undefined
        ? [own]
        : [
            ...(any ? Object.values(node.properties ?? {}) : []),
            ...Object.entries(node.patternProperties ?? {}).flatMap(([pattern, value]) =>
              any || new RegExp(pattern, "u").test(key) ? [value] : [],
            ),
            node.additionalProperties,
            ...(any || /^\d+$/u.test(key) ? [node.items] : []),
          ];
    return found.filter(isNode).map((next) => ({ root, node: next }));
  });
};

const at = (place: Place, path: readonly string[]): readonly Place[] =>
  path.reduce<readonly Place[]>((places, key) => places.flatMap((next) => step(next, key)), [place]);

const files = (["GlobalConfig", "LandofileShape"] as const).map((name): Place => {
  const root = getEditorJsonSchema(name) as Node;
  return { root, node: root };
});
/** Prose names a setting from the top of either file, or from inside a service. */
const scopes = [...files, ...files.flatMap((file) => at(file, ["services", "*"]))];

const wrongNames = (text: string, pattern: RegExp): readonly string[] =>
  [...text.matchAll(pattern)].flatMap(([, name = ""]) => {
    const path = name.split(".");
    const [head = ""] = path;
    const namesSetting =
      files.some((file) => at(file, [head, "*"]).length > 0) || renamedConfigKey(path) !== undefined;
    if (!namesSetting || scopes.some((scope) => at(scope, path).length > 0)) return [];
    // `recipe` is mostly the expression scope, whose options no schema lists.
    if (head === "recipe" || EXPRESSION_FIELD.test(name)) return [];
    return name.endsWith(".internal") || OTHER_NAMES.has(name) ? [] : [name];
  });

const NAME = "[a-zA-Z][\\w-]*(?:\\.(?:[\\w-]+|<[\\w-]+>|\\*))+";
const IN_DOCS = new RegExp(`\`(${NAME})(?::[^\`]*)?\``, "gu");
const IN_MESSAGES = new RegExp(`(?<![\\w./$@#-])(${NAME})(?![\\w/(-])`, "gu");

const filesIn = async function* (patterns: readonly string[]) {
  for (const pattern of patterns) {
    for await (const file of new Bun.Glob(pattern).scan({ cwd: repoRoot })) {
      const path = file.replaceAll("\\", "/");
      // Reference pages are generated from the schemas.
      if (path.includes("node_modules/") || path.startsWith("docs/reference/")) continue;
      yield { file: path, text: await Bun.file(resolve(repoRoot, file)).text() };
    }
  }
};

test("every setting the docs name exists", async () => {
  const wrong: string[] = [];
  const roots = ["docs", "recipes", "templates"].map((root) => `${root}/**/*.{md,mdx}`);
  for await (const { file, text } of filesIn(roots)) {
    for (const [index, line] of text.split("\n").entries()) {
      for (const name of wrongNames(line, IN_DOCS)) wrong.push(`${file}:${index + 1} ${name}`);
    }
  }
  expect(wrong).toEqual([]);
});

test("every setting a shipped message names exists", async () => {
  const wrong: string[] = [];
  const roots = ALL_PACKAGE_SOURCE_ROOTS.filter((root) => root !== "docs/src");
  for await (const { file, text } of filesIn(roots.map((root) => `${root}/**/*.{ts,tsx}`))) {
    if (wrongNames(text, IN_MESSAGES).length === 0) continue;
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    const visit = (node: ts.Node): void => {
      // A literal without a space is an identifier or a file name rather than a message.
      if (
        (ts.isStringLiteralLike(node) ||
          ts.isTemplateHead(node) ||
          ts.isTemplateMiddleOrTemplateTail(node)) &&
        /\s/u.test(node.text.trim())
      ) {
        const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
        for (const name of wrongNames(node.text, IN_MESSAGES)) wrong.push(`${file}:${line} ${name}`);
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  expect(wrong).toEqual([]);
});

test("only a missing or renamed setting is wrong", () => {
  const wrong = [
    "tls.ca.injectIntoServices",
    "network.ca.certs",
    "services.<name>.route",
    "router.httpPorts",
  ];
  const right = ["tls.ca.inherit", "tls.ca.trustHost", "services.web.routes", "includes.0.kind", "router.*"];

  const line = [...wrong, ...right, "node.js"].map((name) => `\`${name}\``).join(" ");
  expect(wrongNames(line, IN_DOCS)).toEqual(wrong);
});
