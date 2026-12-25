#!/usr/bin/env bun
import { lstat, mkdir, readdir, rmdir, unlink } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type { Definition, Image, Link, Nodes, Root, RootContent } from "mdast";
import { toMarkdown } from "mdast-util-to-markdown";
import { DOCS_BASE, DOCS_SITE } from "../docs/src/lib/repository.ts";
import {
  type SourceLinkInventory,
  createSourceLinkInventory,
  describeSourceLink,
  resolveSourceLink,
  sourceLinkNodes,
} from "../docs/src/lib/source-links.ts";
import { discoverRecipeSources } from "./guides/discovery.ts";
import { elementChildren, lineOf, propsOf } from "./guides/mdx.ts";
import type { GuideScenarioAst, GuideStepComponent, GuideStepNode, GuideVariant } from "./guides/model.ts";
import { parseGuideScenarioAst } from "./guides/parser.ts";
import { resolveScenario } from "./guides/resolve.ts";
import { variantsOf } from "./guides/variants.ts";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const isNotFound = (cause: unknown): boolean =>
  cause !== null && typeof cause === "object" && "code" in cause && cause.code === "ENOENT";
// Bun can report EFAULT from recursive rm on Windows. Delete this generated tree
// leaf-first instead, without following links or hiding unexpected errors.
const removeScaffoldTree = async (path: string): Promise<void> => {
  try {
    if (!(await lstat(path)).isDirectory()) {
      await unlink(path);
      return;
    }
    for (const name of await readdir(path)) await removeScaffoldTree(join(path, name));
    await rmdir(path);
  } catch (cause) {
    if (!isNotFound(cause)) throw cause;
  }
};

export interface RecipeReadmeOutput {
  readonly fileName: string;
  readonly relativePath: string;
  readonly markdown: string;
}
export interface BuildRecipeReadmeOptions {
  readonly onlyRecipe?: string;
}
type DisplayedRun = { readonly lang: "bash" | "ts"; readonly text: string };
type StripContext = {
  stepCounter: number;
  readonly cleanups: Array<DisplayedRun>;
  readonly guide: GuideScenarioAst;
  readonly variant: GuideVariant | undefined;
};
const headingNode = (text: string): RootContent => ({
  type: "heading",
  depth: 2,
  children: [{ type: "text", value: text }],
});
const codeNode = (lang: string | null, value: string): RootContent => ({ type: "code", lang, value });
const displayedRun = (component: Extract<GuideStepComponent, { kind: "Run" }>): DisplayedRun => {
  const props = component.props;
  return "runtime" in props
    ? { lang: "ts", text: props.displayCode }
    : { lang: "bash", text: "command" in props ? props.command : props.shell };
};
const cleanupCodeNodes = (runs: ReadonlyArray<DisplayedRun>): ReadonlyArray<RootContent> => {
  const groups: Array<{ readonly lang: DisplayedRun["lang"]; readonly texts: string[] }> = [];
  for (const run of runs) {
    const previous = groups.at(-1);
    if (previous?.lang === run.lang) previous.texts.push(run.text);
    else groups.push({ lang: run.lang, texts: [run.text] });
  }
  return groups.map(({ lang, texts }) => codeNode(lang, texts.join("\n")));
};
const stripStep = (step: GuideStepNode, ctx: StripContext): ReadonlyArray<RootContent> => {
  if (step.components.some((component) => component.kind === "Cleanup")) {
    for (const component of step.components)
      if (component.kind === "Run") ctx.cleanups.push(displayedRun(component));
    return [];
  }
  ctx.stepCounter += 1;
  return [
    headingNode(`${ctx.stepCounter}. ${step.stepName}`),
    ...step.components.flatMap((component) => {
      switch (component.kind) {
        case "Run": {
          const run = displayedRun(component);
          return [codeNode(run.lang, run.text)];
        }
        case "Inspect":
          return [codeNode(null, "(generated at runtime)")];
        case "Inline":
          return [codeNode(component.props.lang, component.props.code)];
        case "Verify":
        case "Fetch":
        case "Variable":
        case "UseFixture":
        case "Cleanup":
          return [];
        default: {
          const exhaustive: never = component;
          return exhaustive;
        }
      }
    }),
  ];
};
const stripGuide = (
  node: Extract<RootContent, { readonly type: "mdxJsxFlowElement" }>,
  ctx: StripContext,
): ReadonlyArray<RootContent> =>
  node.children.flatMap((child) => {
    if (child.type === "mdxJsxFlowElement" && child.name === "Scenario") {
      const { id } = propsOf(child, ctx.guide.sourcePath);
      const scenario = ctx.guide.scenarios.find((candidate) => candidate.id === id);
      if (scenario !== undefined)
        return resolveScenario(ctx.guide, scenario, ctx.variant).publicSteps.flatMap((step) =>
          stripStep(step, ctx),
        );
    }
    return child.type === "mdxJsxFlowElement" || child.type === "mdxFlowExpression" ? [] : [child];
  });

class ScaffoldLinkError extends Error {}

const scaffoldLinkError = (sourcePath: string, node: Link | Image | Definition): ScaffoldLinkError =>
  new ScaffoldLinkError(
    `${sourcePath}:${lineOf(node)}:${node.position?.start.column ?? 1}: ${node.url} cannot be copied into an app. Use an absolute URL, or link to a docs source file by its relative path.`,
  );

const prepareRecipeReadme = (sourcePath: string, content: string) => {
  const guide = parseGuideScenarioAst(sourcePath, content);
  const guideNode = elementChildren(guide.root).find((child) => child.name === "Guide");
  const verbatim = guideNode !== undefined && propsOf(guideNode, sourcePath).scaffoldStrip === false;
  const outputs = variantsOf(guide).map((variant) => {
    const fileName =
      variant === undefined || variant.pairs.length === 0
        ? "default"
        : variant.pairs.map((pair) => pair.value).join(".");
    const relativePath = `recipes/${guide.frontmatter.id}/.scaffold/${fileName}.md`;
    if (verbatim) return { fileName, relativePath, body: content };
    const ctx: StripContext = { stepCounter: 0, cleanups: [], guide, variant };
    const children: RootContent[] = [];
    for (const child of guide.root.children) {
      // Front matter and MDX comments, such as `lando-lint` waivers, carry no reader content.
      if (child.type === "yaml" || child.type === "mdxFlowExpression") continue;
      if (child.type === "mdxJsxFlowElement" && child.name === "Guide")
        children.push(...stripGuide(child, ctx));
      else if (child.type !== "mdxJsxFlowElement" && child.type !== "mdxJsxTextElement") children.push(child);
    }
    if (ctx.cleanups.length > 0) children.push(headingNode("Cleanup"), ...cleanupCodeNodes(ctx.cleanups));
    return { fileName, relativePath, body: { type: "root", children } satisfies Root };
  });
  return { sourcePath, root: guide.root, verbatim, outputs };
};

const portableUrl = /^(?:$|\/\/|[?#]|[a-z][a-z\d+.-]*:)/iu;

/** Links to publish. `lando init` copies scaffolds into apps, so any other repository path fails. */
const repositoryLinks = ({ sourcePath, root, verbatim }: ReturnType<typeof prepareRecipeReadme>) => {
  const links = sourceLinkNodes(root).filter(({ url }) => !portableUrl.test(url));
  if (verbatim && links[0] !== undefined) throw scaffoldLinkError(sourcePath, links[0]);
  const publishable = new Set<Nodes>(links);
  const pending: Nodes[] = [root];
  for (let node = pending.pop(); node !== undefined; node = pending.pop()) {
    if ((node.type === "image" || node.type === "definition") && !publishable.has(node))
      if (!portableUrl.test(node.url)) throw scaffoldLinkError(sourcePath, node);
    if ("children" in node) pending.push(...node.children);
  }
  return links;
};

const renderRecipeReadme = (
  draft: ReturnType<typeof prepareRecipeReadme>,
  links: ReturnType<typeof repositoryLinks>,
  sourceLinks: SourceLinkInventory | undefined,
): ReadonlyArray<RecipeReadmeOutput> => {
  for (const link of links) {
    if (sourceLinks !== undefined) {
      const source = resolve(sourceLinks.repoRoot, draft.sourcePath);
      const target = describeSourceLink(link.url, source, sourceLinks);
      if (target.kind === "page" || target.url !== link.url) {
        const url =
          target.kind === "page" ? resolveSourceLink(target.sourceUrl, source, sourceLinks) : target.url;
        link.url = new URL(url, DOCS_SITE).href;
        continue;
      }
    }
    throw scaffoldLinkError(draft.sourcePath, link);
  }
  return draft.outputs.map(({ fileName, relativePath, body }) => ({
    fileName,
    relativePath,
    markdown: typeof body === "string" ? body : toMarkdown(body),
  }));
};

export const stripRecipeReadme = (
  sourcePath: string,
  content: string,
  sourceLinks?: SourceLinkInventory,
): ReadonlyArray<RecipeReadmeOutput> => {
  const draft = prepareRecipeReadme(sourcePath, content);
  return renderRecipeReadme(draft, repositoryLinks(draft), sourceLinks);
};

export const discoverRecipeReadmeMdxFiles = async (root = REPO_ROOT): Promise<ReadonlyArray<string>> => {
  return (await discoverRecipeSources(root))
    .filter((path) => path.endsWith(".mdx"))
    .sort((a, b) => a.localeCompare(b));
};
export const buildRecipeReadmes = async (
  root = REPO_ROOT,
  options: BuildRecipeReadmeOptions = {},
): Promise<ReadonlyArray<string>> => {
  const files = (await discoverRecipeReadmeMdxFiles(root)).filter(
    (path) => options.onlyRecipe === undefined || path.split("/")[1] === options.onlyRecipe,
  );
  const drafts = await Promise.all(
    files.map(async (path) => prepareRecipeReadme(path, await Bun.file(resolve(root, path)).text())),
  );
  const prepared = drafts.map((draft) => ({ draft, links: repositoryLinks(draft) }));
  const sourceLinks = prepared.some(({ links }) => links.length > 0)
    ? await createSourceLinkInventory(root, DOCS_BASE, DOCS_SITE)
    : undefined;
  const outputs = prepared.flatMap(({ draft, links }) => renderRecipeReadme(draft, links, sourceLinks));
  for (const dir of new Set(outputs.map((output) => dirname(output.relativePath)))) {
    const scaffold = resolve(root, dir);
    await removeScaffoldTree(scaffold);
    await mkdir(scaffold, { recursive: true });
  }
  for (const output of outputs) await Bun.write(resolve(root, output.relativePath), output.markdown);
  return outputs.map((output) => output.relativePath).sort((a, b) => a.localeCompare(b));
};
if (import.meta.main) {
  try {
    process.stdout.write(`${JSON.stringify(await buildRecipeReadmes(REPO_ROOT), null, 2)}\n`);
  } catch (error) {
    process.stderr.write(
      `${error instanceof Error ? (error.stack ?? error.message) : JSON.stringify(error, null, 2)}\n`,
    );
    process.exitCode = 1;
  }
}
