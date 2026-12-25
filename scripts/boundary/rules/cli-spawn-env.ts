import ts from "@typescript/typescript6";

import type { BoundaryRule } from "../types.ts";
import { bindingOf, unwrap } from "./cli-spawn-bindings.ts";
import { makeCliTracer } from "./cli-spawn-trace.ts";

interface SpawnSite {
  readonly method: string;
  readonly line: number;
  readonly command: ts.Expression | undefined;
  readonly options: ts.Expression | undefined;
}

const propertyNamed = (object: ts.ObjectLiteralExpression, name: string): ts.Expression | undefined => {
  for (const property of object.properties) {
    if (ts.isPropertyAssignment(property) && ts.isIdentifier(property.name) && property.name.text === name) {
      return property.initializer;
    }
    if (ts.isShorthandPropertyAssignment(property) && property.name.text === name) return property.name;
  }
  return undefined;
};

const spawnSites = (source: ts.SourceFile): readonly SpawnSite[] => {
  const sites: SpawnSite[] = [];
  const visit = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      ts.isIdentifier(node.expression.expression) &&
      node.expression.expression.text === "Bun" &&
      (node.expression.name.text === "spawn" || node.expression.name.text === "spawnSync")
    ) {
      const [first, second] = node.arguments;
      const objectForm = second === undefined && first !== undefined && ts.isObjectLiteralExpression(first);
      sites.push({
        method: `Bun.${node.expression.name.text}`,
        line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1,
        command: objectForm ? propertyNamed(first, "cmd") : first,
        options: objectForm ? first : second,
      });
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return sites;
};

/**
 * True unless `options` can omit `env`. A value the scan cannot see (a parameter, a call result, or
 * a spread of either) gets the benefit of the doubt; a conditional spread must set `env` on every arm,
 * and a binding that spreads itself (`options = { ...options, stdout }`) keeps what its other values set.
 */
const passesEnv = (input: ts.Expression | undefined, seen: ReadonlySet<ts.Node> = new Set()): boolean => {
  if (input === undefined) return false;
  const node = unwrap(input);
  if (seen.has(node)) return true;
  const passes = (next: ts.Expression): boolean => passesEnv(next, new Set([...seen, node]));
  if (ts.isConditionalExpression(node)) return passes(node.whenTrue) && passes(node.whenFalse);
  if (ts.isIdentifier(node)) {
    const binding = bindingOf(node);
    return binding?.kind !== "values" || binding.values.length === 0 || binding.values.every(passes);
  }
  if (!ts.isObjectLiteralExpression(node)) return true;
  return (
    propertyNamed(node, "env") !== undefined ||
    node.properties.some((property) => ts.isSpreadAssignment(property) && passes(property.expression))
  );
};

/** Repository scripts run under `bun run`, outside the test preload that rewrites `process.env`; their tests do not. */
const runsUnderTestPreload = (relativePath: string): boolean =>
  !relativePath.startsWith("scripts/") || /\.test\.tsx?$/u.test(relativePath);

export const cliSpawnEnvRule = {
  id: "cli-spawn-env",
  scope: {
    roots: ["*/test", "plugins/*/test", "core/src/testing", "scripts"],
    extensions: [".ts", ".tsx"],
    excludeDirNames: ["node_modules", "dist"],
  },
  carveOuts: { files: [], prefixes: [] },
  passMessage: "CLI spawn env check passed.",
  failureHeadline:
    "CLI spawn env check failed. Under `bun test`, Bun.spawn/Bun.spawnSync without `env` hand the child the environment from process start, which lacks the isolated Lando roots the test preload sets, so a child that runs Lando reads and writes the developer's real Lando config and state. Pass `env` (for example `{ ...process.env }`) or use runSource/runProcess from core/test/cli/subprocess-support.ts.",
  onProgram: async (context) => {
    const tracer = makeCliTracer(context);
    for (const file of context.files) {
      if (!runsUnderTestPreload(file.relativePath) || !(await context.text(file)).includes("Bun.spawn"))
        continue;
      for (const site of spawnSites(await context.sourceFile(file))) {
        if (site.command === undefined || passesEnv(site.options)) continue;
        if (await tracer.launchesCli(file.relativePath, site.command)) {
          context.report(file.relativePath, site.line, `${site.method} runs Lando without env`);
        }
      }
    }
  },
} satisfies BoundaryRule;
