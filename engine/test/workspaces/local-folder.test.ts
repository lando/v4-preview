import { expect, test } from "bun:test";
import { join } from "node:path";
import { id8, workspaceFolder } from "../../src/workspaces/folder.ts";

test("uses the first eight characters after ws_ and places the folder beside the project", () => {
  expect(id8("ws_3F2A9C1E-aaaa-bbbb")).toBe("3f2a9c1e");
  expect(workspaceFolder("/home/me/code/shop", "fix-cart", "ws_3F2A9C1E-aaaa-bbbb")).toBe(
    join("/home/me/code/shop.workspaces", "fix-cart-3f2a9c1e"),
  );
});
