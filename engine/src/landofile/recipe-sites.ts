import {
  type ExpressionTemplate,
  expressionScopeMembers,
  parseLandofileValueEither,
} from "@lando/sdk/expressions";
import { inertLandofilePath, isPlainRecord } from "@lando/sdk/landofile";
import { Result } from "effect";

interface RecipeSite {
  readonly path: string;
  readonly source: string;
  readonly template: ExpressionTemplate;
  readonly options: ReadonlySet<string>;
}

/** Dotted path in the grammar `getAtPath` reads: `services.web.env`, `tooling.test.cmds[0]`. */
export const dotPath = (segments: ReadonlyArray<string | number>): string =>
  segments.reduce<string>(
    (accumulator, segment) =>
      typeof segment === "number"
        ? `${accumulator}[${segment}]`
        : accumulator === ""
          ? segment
          : `${accumulator}.${segment}`,
    "",
  );

/** Explain can show known sites even when the walk cannot prove that an option is unused. */
export const collectRecipeSites = (value: unknown, filePath: string) => {
  const sites: RecipeSite[] = [];
  let analyzable = true;
  const visit = (current: unknown, path: ReadonlyArray<string | number>): void => {
    if (inertLandofilePath(path)) return;
    if (typeof current === "string") {
      if (!current.includes("{{")) return;
      const parsed = parseLandofileValueEither(current, { filePath });
      if (Result.isFailure(parsed)) {
        analyzable = false;
        return;
      }
      const reads = expressionScopeMembers(parsed.success, "recipe");
      if (!reads.analyzable) analyzable = false;
      if (reads.members.size > 0)
        sites.push({
          path: dotPath(path),
          source: current,
          template: parsed.success,
          options: reads.members,
        });
      return;
    }
    if (Array.isArray(current)) {
      for (const [index, entry] of current.entries()) visit(entry, [...path, index]);
    } else if (isPlainRecord(current)) {
      for (const [key, entry] of Object.entries(current)) visit(entry, [...path, key]);
    }
  };
  visit(value, []);
  return { sites, analyzable };
};
