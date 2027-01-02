import { expect, test } from "bun:test";
import { stripAnsi } from "@lando/renderer/console-layout";
import { ServiceName } from "@lando/sdk/schema";
import { renderInfoAppResult } from "../../src/cli/commands/info-render.ts";
import { decorated, result, service } from "./info-storage-fixtures.ts";

const url = "https://shop.lndo.site/wp-admin/";
const input = {
  ...result(service("web", undefined)),
  pages: [
    { name: "admin", path: "wp-admin/", url },
    { name: "mail", service: ServiceName.make("mailpit"), path: "" },
  ],
};

test("piped info prints one row for each page", () => {
  const lines = renderInfoAppResult(input).split("\n");
  expect(lines).toContain(`page\tadmin\t${url}`);
  expect(lines).toContain("page\tmail\t-");
});

test("the terminal panel lists pages, and says which have nothing to open", () => {
  const text = stripAnsi(renderInfoAppResult(input, decorated(100)));
  expect(text).toContain("Pages");
  expect(text).toMatch(/admin\s.*https:\/\/shop\.lndo\.site\/wp-admin\//u);
  expect(text).toMatch(/mail\s.*not available/u);
});

test("info without pages shows no Pages section", () => {
  expect(stripAnsi(renderInfoAppResult(result(service("web", undefined)), decorated(100)))).not.toContain(
    "Pages",
  );
});
