import { expect, test } from "bun:test";
import { resolve } from "node:path";
import { stripRecipeReadme } from "../../../scripts/build-recipe-readmes.ts";

const sourcePath = "recipes/example/README.mdx";
const repoRoot = resolve(import.meta.dirname, "../../..");
const diagram = "https://example.test/images/diagram.svg";
const docs = "https://lando.github.io/v4-preview/";
const github = "https://github.com/lando/v4-preview/";
const sourceLinks = {
  repoRoot,
  base: "/v4-preview/",
  site: "https://lando.github.io",
  pages: new Map([[resolve(repoRoot, "docs/guides/setup.mdx"), "guides/custom-setup"]]),
  files: new Set([resolve(repoRoot, "recipes/example/credits.md")]),
  directories: new Set([resolve(repoRoot, "recipes/example/options")]),
  schemas: new Map<string, string>(),
};
const codeExample = "[guide](/guides/custom-setup/)";
const recipeReadme = (guideAttributes = ""): string => `---
id: example
provider: test
axes:
  db: [postgres, mysql]
---

[Setup](../../docs/guides/setup.mdx#start) and [credits][credits].

[credits]: ./credits.md

<Guide${guideAttributes}>

> - [Options](./options/?mode=all#database)
> - ![Diagram](${diagram})
> - ![Diagram reference][diagram]

[diagram]: ${diagram}

[External](https://example.org/guide) · [Contact](mailto:docs@example.org) ·
[Network](//example.org/guide) · [Root](/guides/custom-setup/?mode=all#start) · [Section](#next)

\`${codeExample}\`

\`\`\`md
${codeExample}
\`\`\`

  <Scenario id="reader" render>
    <Step name="version"><Run command="lando version" /></Step>
  </Scenario>
</Guide>
`;

test("scaffold links resolve outside the repository in every generated variant (#3946)", () => {
  const outputs = stripRecipeReadme(sourcePath, recipeReadme(), sourceLinks);

  expect(outputs.map(({ fileName }) => fileName)).toEqual(["postgres", "mysql"]);
  for (const { markdown } of outputs) {
    const links: string[] = [];
    const images: string[] = [];
    Bun.markdown.render(markdown, {
      link: (_, { href }) => {
        links.push(href);
        return "";
      },
      image: (_, { src }) => {
        images.push(src);
        return "";
      },
    });

    expect(links).toEqual([
      `${docs}guides/custom-setup/#start`,
      `${github}blob/main/recipes/example/credits.md`,
      `${github}tree/main/recipes/example/options?mode=all#database`,
      "https://example.org/guide",
      "mailto:docs@example.org",
      "//example.org/guide",
      `${docs}guides/custom-setup/?mode=all#start`,
      "#next",
    ]);
    expect(images).toEqual([diagram, diagram]);
  }
});

test("scaffold generation preserves link examples in inline and fenced code", () => {
  const outputs = stripRecipeReadme(sourcePath, recipeReadme(), sourceLinks);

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
  const source = `---\nid: example\naxes:\n  db: [postgres, mysql]\n---\n\n[Setup](${docs}guides/custom-setup/) ![Diagram](${diagram})\n\n<Guide scaffoldStrip={false} />\n`;

  const outputs = stripRecipeReadme(sourcePath, source);

  expect(outputs.map(({ fileName, markdown }) => [fileName, markdown])).toEqual([
    ["postgres", source],
    ["mysql", source],
  ]);
});

test.each([
  ["/guides/typo/", ""],
  ["../../docs/guides/missing.mdx", ""],
  ["/guides/custom-setup/", " scaffoldStrip={false}"],
])("rejects a scaffold link that cannot be made portable: %s%s", (url, attributes) => {
  const source = `---\nid: example\n---\n\n[Guide](${url})\n\n<Guide${attributes} />\n`;
  expect(() => stripRecipeReadme(sourcePath, source, sourceLinks)).toThrow(
    /recipes\/example\/README\.mdx:5:1:.*absolute URL/,
  );
});

test.each([
  ["![Diagram](./diagram.svg)", "", 5],
  ["![Diagram](/images/diagram.svg)", " scaffoldStrip={false}", 5],
  ["![Diagram][asset]\n\n[asset]: ./diagram.svg", " scaffoldStrip={false}", 7],
])("rejects a non-absolute scaffold image: %s%s", (body, attributes, line) => {
  const source = `---\nid: example\n---\n\n${body}\n\n<Guide${attributes} />\n`;
  expect(() => stripRecipeReadme(sourcePath, source, sourceLinks)).toThrow(
    new RegExp(`recipes/example/README\\.mdx:${line}:1:.*absolute URL`),
  );
});
