import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LandofileExpressionEvalError } from "@lando/sdk/errors";
import { makeLandofileLoadHelperOverrides } from "../src/load-expression-decoders.ts";
import { DEFAULT_LANDOFILE_LOAD_POLICY, LandofileFileSession } from "../src/load-expression-file.ts";

test.each([
  ["escaped invalid identifier character", "{a\\u002d: 1}"],
  ["NUL followed by trailing input", "1\0 2"],
])("fromJson5 refuses %s", async (_description, source) => {
  const appRoot = await mkdtemp(join(tmpdir(), "lando-json5-"));
  try {
    await Bun.write(join(appRoot, "invalid.json5"), source);
    const session = new LandofileFileSession(
      {
        appRoot,
        sourcePath: join(appRoot, ".lando.yml"),
        sourceRoot: appRoot,
        layer: "canonical",
      },
      DEFAULT_LANDOFILE_LOAD_POLICY,
    );
    const { fromJson5 } = makeLandofileLoadHelperOverrides(session);
    if (fromJson5 === undefined) throw new Error("expected fromJson5 helper");

    const ref = session.load("./invalid.json5");
    let caught: unknown;
    try {
      fromJson5([ref], {});
    } catch (cause) {
      caught = cause;
    }

    expect(caught).toBeInstanceOf(LandofileExpressionEvalError);
    if (!(caught instanceof LandofileExpressionEvalError)) throw new Error("expected eval error");
    expect(caught.cause).toBeInstanceOf(SyntaxError);
  } finally {
    await rm(appRoot, { recursive: true, force: true });
  }
});
