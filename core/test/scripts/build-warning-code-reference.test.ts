import { expect, test } from "bun:test";
import { COMMAND_WARNING_CODES } from "@lando/sdk/schema";
import { compile } from "@mdx-js/mdx";
import remarkFrontmatter from "remark-frontmatter";
import remarkGfm from "remark-gfm";
import { renderWarningCodeReference } from "../../../scripts/build-warning-code-reference.ts";

test("renders each descriptor in its anchored row without interpreting its values as MDX", async () => {
  const page = renderWarningCodeReference({
    LANDO_SAMPLE: {
      summary: "Service <db> uses {old|new}.",
      remediation: "Run `lando start`.",
      context: { "db|name": "The database." },
      owner: "plugin`owner",
    },
  });
  expect(page).toContain(
    '| <span id="LANDO_SAMPLE">` LANDO_SAMPLE `</span> | Service &#60;db&#62; uses &#123;old&#124;new&#125;. | Run ` lando start `. | ` db\\|name `: The database. | `` plugin`owner `` |',
  );
  await compile(page, { remarkPlugins: [remarkFrontmatter, remarkGfm] });
});

test("publishes one link target for every SDK warning code", async () => {
  const page = renderWarningCodeReference();
  expect([...page.matchAll(/<span id="([^"]+)">/gu)].map((match) => match[1]).sort()).toEqual(
    Object.keys(COMMAND_WARNING_CODES).sort(),
  );
  await compile(page, { remarkPlugins: [remarkFrontmatter, remarkGfm] });
});
