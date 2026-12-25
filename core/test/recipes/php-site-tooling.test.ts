import { expect, test } from "bun:test";
import { loadBuiltinRecipe } from "../_support/recipe-output.ts";

test.each(["lamp", "backdrop", "joomla"])(
  "%s compiler retains PHP tooling and offers create-project only with Composer",
  async (id) => {
    const enabled = await loadBuiltinRecipe(id);
    const disabled = await loadBuiltinRecipe(id, { composer: false });
    expect(enabled.document.tooling).toMatchObject({
      "create-project": { service: "appserver", cmd: "lando-create-project" },
      php: { service: "appserver", cmds: ["php"] },
    });
    expect(disabled.document.tooling?.["create-project"]).toBeUndefined();
    expect(disabled.document.tooling?.php).toEqual(enabled.document.tooling?.php);
  },
);
