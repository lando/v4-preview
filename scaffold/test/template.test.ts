import { expect, test } from "bun:test";
import { Effect } from "effect";
import { compileTemplateSource, renderTemplateFile } from "../src/template.ts";

const manifest = "id: greeting\ntitle: Greeting\ndescription: A starter\nversion: 1.0.0\n";
const encode = (text: string) => new TextEncoder().encode(text);

test.each(["", "steps:\n  - files: {}\n"])(
  "compiles the default file set and text questions (%#)",
  async (steps) => {
    const source = `${manifest}questions:\n  - name: title\n    type: text\n    message: Title\n    default: Welcome\n${steps}`;
    const template = await Effect.runPromise(compileTemplateSource(encode(source)));
    expect(template.step.files.directory).toBe("files");
    const content = await Effect.runPromise(
      renderTemplateFile("readme.tmpl", encode("# {{ answers.title }}"), {
        answers: { title: template.questions[0]?.default },
      }),
    );
    expect(content).toEqual(encode("# Welcome"));
  },
);

test.each([
  "steps:\n  - run: touch unexpected\n",
  "steps:\n  - files:\n      directory: ../outside\n",
  "steps:\n  - when: 'false'\n    files: {}\n",
  "steps:\n  - files: {}\n  - files: {}\n",
  "steps:\n  - message: ignored\n",
  "lando:\n  recipe: lamp\n",
  "questions:\n  - name: password\n    type: secret\n    message: Password\n",
  "questions:\n  - name: a\n    type: text\n    message: First\n  - name: a\n    type: text\n    message: Second\n",
  "target: existing\n",
  "version: 1.2.3\n",
  "__proto__: {}\n",
])("rejects unsupported or ambiguous manifest content: %s", async (extra) => {
  const result = await Effect.runPromise(Effect.result(compileTemplateSource(encode(manifest + extra))));
  expect(result).toMatchObject({ _tag: "Failure", failure: { _tag: "TemplateManifestError" } });
});

test.each([encode("{{ env.HOME }}"), encode("{{ unknown }}"), new Uint8Array([0xff])])(
  "does not interpolate host data, invent missing values, or silently repair invalid UTF-8 (%#)",
  async (input) => {
    const result = await Effect.runPromise(Effect.result(renderTemplateFile("file.tmpl", input, {})));
    expect(result).toMatchObject({ _tag: "Failure", failure: { _tag: "TemplateManifestError" } });
  },
);
