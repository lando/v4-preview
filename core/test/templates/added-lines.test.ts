import { expect, test } from "bun:test";
import { insertedLines } from "../../src/cli/templates/added-lines.ts";

test.each([
  [
    "a list entry that shares a prefix with its neighbor",
    "includes:\n  - .lando/mail.yml\nservices: {}\n",
    "includes:\n  - .lando/mail.yml\n  - .lando/mail2.yml\nservices: {}\n",
    ["  - .lando/mail2.yml"],
  ],
  [
    "a new block at the end",
    "name: shop\n",
    "name: shop\nincludes:\n  - a.yml\n",
    ["includes:", "  - a.yml"],
  ],
  [
    "an entry on a line the user wrote",
    "includes: [secret.yml]\r\nname: shop\r\n",
    "includes: [secret.yml, a.yml]\r\nname: shop\r\n",
    ["a.yml"],
  ],
  [
    "a line after a file with no final newline",
    "name: shop",
    "name: shop\nincludes: [a.yml]\n",
    ["includes: [a.yml]"],
  ],
])("lists only %s", (_name, before, after, added) => {
  expect(insertedLines(before, after)).toEqual(added);
});
