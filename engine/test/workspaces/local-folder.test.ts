import { expect, test } from "bun:test";
import {
  WORKSPACE_NAME_MAX_LENGTH,
  hasWorkspaceFolderName,
  id8,
  isWorkspaceName,
  workspaceFolder,
} from "../../src/workspaces/folder.ts";

test("uses the first eight characters after ws_ and places the folder beside the project", () => {
  expect(id8("ws_3F2A9C1E-aaaa-bbbb")).toBe("3f2a9c1e");
  expect(workspaceFolder("/home/me/code/shop", "fix-cart", "ws_3F2A9C1E-aaaa-bbbb")).toBe(
    "/home/me/code/shop.fix-cart-3f2a9c1e",
  );
});

test.each(["/x/shop", "/x/my shop", "/x/shop.dev", "/x/.dotfiles", "/x/a\nb"])(
  "recognizes every folder it can give a workspace of %j",
  (project) => {
    for (const name of ["a", "1", "fix-cart", "a-1-b", "deadbeef", "a".repeat(WORKSPACE_NAME_MAX_LENGTH)]) {
      expect(isWorkspaceName(name)).toBe(true);
      expect(hasWorkspaceFolderName(workspaceFolder(project, name, `ws_${crypto.randomUUID()}`))).toBe(true);
    }
  },
);

test.each([
  "shop",
  "shop-3f2a9c1e",
  "shop.3f2a9c1e",
  "shop.fix-3f2a9c1",
  "shop.fix-3f2a9c1e0",
  "shop.fix-3F2A9C1E",
  "shop.Fix-3f2a9c1e",
  "shop.fix--3f2a9c1e",
  "shop.-fix-3f2a9c1e",
  "shop.fix_cart-3f2a9c1e",
  "shop.fix-3f2a9c1e.kept",
  ".fix-3f2a9c1e",
  `shop.${"a".repeat(WORKSPACE_NAME_MAX_LENGTH + 1)}-3f2a9c1e`,
])("takes %s for an ordinary folder", (name) => {
  expect(hasWorkspaceFolderName(`/x/${name}`)).toBe(false);
});
