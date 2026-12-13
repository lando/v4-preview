import { expect, test } from "bun:test";
import { stripRecipeReadme } from "../../../scripts/build-recipe-readmes.ts";

const sourcePath = "recipes/example/README.mdx";
const repo = "https://example.test/repo/";
const codeExample = "[guide](../../docs/setup.mdx)";
const recipeReadme = (guideAttributes = ""): string => `---
id: example
provider: test
axes:
  db: [postgres, mysql]
---

[Setup](../../docs/setup.mdx#start) and [credits][credits].

[credits]: ./credits.md

<Guide${guideAttributes}>

> - [Options](options/advanced.md?mode=all#database)
> - ![Diagram](./images/diagram.svg)

[External](https://example.org/guide) · [Contact](mailto:docs@example.org) ·
[Network](//example.org/guide) · [Root](/help) · [Section](#next)

\`${codeExample}\`

\`\`\`md
${codeExample}
\`\`\`

  <Scenario id="reader" render>
    <Step name="version"><Run command="lando version" /></Step>
  </Scenario>
</Guide>
`;

test("scaffold links and images resolve from every generated variant", () => {
  const outputs = stripRecipeReadme(sourcePath, recipeReadme());

  expect(outputs.map(({ fileName }) => fileName)).toEqual(["postgres", "mysql"]);
  for (const { relativePath, markdown } of outputs) {
    const base = new URL(relativePath, repo);
    const links: string[] = [];
    const images: string[] = [];
    Bun.markdown.render(markdown, {
      link: (_, { href }) => {
        links.push(href);
        return "";
      },
      image: (_, { src }) => {
        images.push(new URL(src, base).href);
        return "";
      },
    });

    expect(links.slice(0, 3).map((href) => new URL(href, base).href)).toEqual([
      `${repo}docs/setup.mdx#start`,
      `${repo}recipes/example/credits.md`,
      `${repo}recipes/example/options/advanced.md?mode=all#database`,
    ]);
    expect(links.slice(3)).toEqual([
      "https://example.org/guide",
      "mailto:docs@example.org",
      "//example.org/guide",
      "/help",
      "#next",
    ]);
    expect(images).toEqual([`${repo}recipes/example/images/diagram.svg`]);
  }
});

test("scaffold generation preserves link examples in inline and fenced code", () => {
  const outputs = stripRecipeReadme(sourcePath, recipeReadme());

  for (const { markdown } of outputs) {
    const examples: string[] = [];
    Bun.markdown.render(markdown, {
      codespan: (text) => {
        examples.push(text);
        return "";
      },
      code: (text, meta) => {
        if (meta?.language === "md") examples.push(text.trimEnd());
        return "";
      },
    });

    expect(examples).toEqual([codeExample, codeExample]);
  }
});

test("verbatim scaffolds retain the authored destinations and bytes in every variant", () => {
  const source = recipeReadme(" scaffoldStrip={false}");

  const outputs = stripRecipeReadme(sourcePath, source);

  expect(outputs.map(({ fileName, markdown }) => [fileName, markdown])).toEqual([
    ["postgres", source],
    ["mysql", source],
  ]);
});
