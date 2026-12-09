import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { compareArtifactSets } from "../../../scripts/check-schema-compatibility.ts";
import {
  liveExceptions,
  reviewedExceptions,
} from "../../../scripts/schema-compatibility/exception-liveness.ts";
import {
  EXCEPTIONS_DIRECTORY,
  applyExceptionRewrite,
  loadExceptionFiles,
  serializeExceptionFile,
} from "../../../scripts/schema-compatibility/exceptions.ts";
import type { JsonSchema } from "../../../scripts/schema-compatibility/model.ts";
import { SchemaCompatibilityInputError } from "../../../scripts/schema-compatibility-artifacts.ts";
import { at, change, exceptionFile, finding, rewrite, writtenFile } from "./fixtures/exception-drafts.ts";

const unchangedPlan = { writes: [], deletes: [], draft: undefined };

describe("exception directory loading", () => {
  test.each([
    ["a symlinked directory", "symlinked-directory"],
    ["a *.json entry that is a directory", "json-directory"],
    ["a *.json entry that is a symlink", "json-symlink"],
    ["an uppercase .JSON name", "uppercase-name"],
    ["a name with a tab", "tab-name"],
  ] as const)("the working-tree loader rejects %s", async (_label, shape) => {
    const root = await mkdtemp(join(tmpdir(), "lando-compat-exceptions-"));
    try {
      const directory = join(root, EXCEPTIONS_DIRECTORY);
      const valid = serializeExceptionFile(exceptionFile("x", "Reviewed.", change("a", at("schema:A"))));
      if (shape === "symlinked-directory") {
        await Bun.write(join(root, "elsewhere/a.json"), valid);
        await mkdir(join(root, "sdk"), { recursive: true });
        await symlink(join(root, "elsewhere"), directory);
      } else if (shape === "json-directory") {
        await mkdir(join(directory, "nested.json"), { recursive: true });
      } else if (shape === "uppercase-name") {
        await Bun.write(join(directory, "ABC.JSON"), valid);
      } else if (shape === "tab-name") {
        await Bun.write(join(directory, "a\tb.json"), valid);
      } else {
        await Bun.write(join(root, "elsewhere/a.json"), valid);
        await mkdir(directory, { recursive: true });
        await symlink(join(root, "elsewhere/a.json"), join(directory, "link.json"));
      }

      await expect(loadExceptionFiles(root)).rejects.toBeInstanceOf(SchemaCompatibilityInputError);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("the working-tree loader reads a conforming name and ignores other entries", async () => {
    const root = await mkdtemp(join(tmpdir(), "lando-compat-exceptions-"));
    try {
      const file = exceptionFile("x", "Reviewed.", change("a", at("schema:A")));
      await Bun.write(
        join(root, EXCEPTIONS_DIRECTORY, "v2.port-removal_1.json"),
        serializeExceptionFile(file),
      );
      await Bun.write(join(root, EXCEPTIONS_DIRECTORY, "README.md"), "# Exceptions\n");

      const loaded = await loadExceptionFiles(root);

      expect(loaded).toEqual([{ ...file, path: `${EXCEPTIONS_DIRECTORY}/v2.port-removal_1.json` }]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("a missing directory holds no exceptions and an unreadable one fails", async () => {
    const root = await mkdtemp(join(tmpdir(), "lando-compat-exceptions-"));
    try {
      expect(await loadExceptionFiles(root)).toEqual([]);
      await Bun.write(join(root, "sdk/.keep"), "");
      await writeFile(join(root, EXCEPTIONS_DIRECTORY), "not a directory");
      await expect(loadExceptionFiles(root)).rejects.toBeInstanceOf(SchemaCompatibilityInputError);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("applying a rewrite plan on disk", () => {
  test.each([
    ["the draft it replaces was justified", "draft"],
    ["a file it deletes was edited", "unchanged"],
  ] as const)("refuses to apply when %s after loading, leaving the author's file", async (_label, kind) => {
    const root = await mkdtemp(join(tmpdir(), "lando-compat-apply-race-"));
    try {
      const loaded =
        kind === "draft"
          ? exceptionFile("draft", "", change("f", at("schema:Old")))
          : exceptionFile("old", "Merged earlier.", change("a", at("schema:A")));
      const plan = rewrite({
        files: [loaded],
        baseFiles: kind === "draft" ? [] : [loaded],
        findings: [finding("b", at("schema:B"))],
      });
      const authored = serializeExceptionFile({ ...loaded, justification: "Written during the run." });
      await Bun.write(join(root, loaded.path), authored);

      const apply = applyExceptionRewrite(root, plan);

      await expect(apply).rejects.toBeInstanceOf(SchemaCompatibilityInputError);
      expect(await Bun.file(join(root, loaded.path)).text()).toBe(authored);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("deletes and writes on disk in one apply", async () => {
    const root = await mkdtemp(join(tmpdir(), "lando-compat-apply-"));
    try {
      const old = exceptionFile("old", "Merged earlier.", change("a", at("schema:A")));
      await Bun.write(join(root, old.path), serializeExceptionFile(old));
      const plan = rewrite({ files: [old], baseFiles: [old], findings: [finding("b", at("schema:B"))] });

      await applyExceptionRewrite(root, plan);

      expect(await readdir(join(root, EXCEPTIONS_DIRECTORY))).toEqual([
        writtenFile(plan, plan.draft).path.slice(EXCEPTIONS_DIRECTORY.length + 1),
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("fix:compat-exceptions round trip", () => {
  const surface = "schema:Config";
  const artifacts = (properties: Readonly<Record<string, JsonSchema>>) =>
    new Map([
      [
        surface,
        {
          surface,
          polarity: "output" as const,
          schema: { type: "object", properties, additionalProperties: false },
        },
      ],
    ]);
  const before = artifacts({ name: { type: "string" }, port: { type: "number" } });
  const after = artifacts({ name: { type: "string" } });

  const check = async (root: string) => {
    const files = await loadExceptionFiles(root);
    const exceptions = reviewedExceptions(liveExceptions(files, []));
    const findings = compareArtifactSets(before, after, { exceptions });
    return { findings, plan: rewrite({ files, findings }) };
  };

  test("a drafted, then justified, finding is accepted and leaves nothing to plan", async () => {
    const root = await mkdtemp(join(tmpdir(), "lando-compat-round-trip-"));
    try {
      const first = await check(root);
      await applyExceptionRewrite(root, first.plan);
      const draftPath = join(root, writtenFile(first.plan, first.plan.draft).path);
      const draft = await Bun.file(draftPath).text();
      await Bun.write(
        draftPath,
        draft.replace('"justification": ""', '"justification": "Nothing read port."'),
      );

      const second = await check(root);

      expect(first.findings).toEqual([expect.objectContaining({ verdict: "breaking", accepted: false })]);
      expect(second.findings).toEqual([expect.objectContaining({ verdict: "breaking", accepted: true })]);
      expect(second.plan).toMatchObject(unchangedPlan);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
