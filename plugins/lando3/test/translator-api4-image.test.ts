import { expect, test } from "bun:test";
import { Effect } from "effect";
import { document, documentSet } from "./fixtures/fake-decomposers.ts";
import { makeTestTranslator } from "./fixtures/test-ports.ts";

const translate = (image: string) =>
  Effect.runPromise(
    makeTestTranslator().translate(
      documentSet([document(".lando.yml", `services:\n  web:\n    api: 4\n    image: ${image}\n`)]),
    ),
  );

test.each(["nginx:1.26", "{imagefile: 'nginx:1.26', context: []}"])(
  "keeps the unmodified image reference in %s",
  async (image) => {
    const result = await translate(image);
    expect(result.outputs[0]?.fragment).toHaveProperty("services.web.image", "nginx:1.26");
    expect(result.outputs[0]?.fragment).not.toHaveProperty("services.web.build");
  },
);

test("copies local context into an image in order with legacy ownership and permission precedence", async () => {
  const result = await translate(`{
      imagefile: 'nginx:1.26',
      context: [
        './config.txt:/etc/example/config.txt',
        {src: './script.sh', dest: '/usr/local/bin/script', user: 10, group: 20, owner: old, perms: '755', permissions: '644'},
        {source: './data'},
      ],
    }`);
  expect(result.outputs[0]?.fragment).toHaveProperty("services.web.build", {
    context: ".",
    dockerfile_inline: [
      "FROM nginx:1.26",
      'COPY ["config.txt","/etc/example/config.txt"]',
      'COPY --chown=10:20 --chmod=755 ["script.sh","/usr/local/bin/script"]',
      'COPY ["data","/data"]',
    ].join("\n"),
  });
});

test("preserves directory destinations for files and directory contents", async () => {
  const result = await translate(`{
      imagefile: alpine,
      context: [
        {source: first.txt, target: /etc/example/},
        './second.txt:/etc/example/',
        './assets/:/var/www/assets/',
        {source: './templates/'},
      ],
    }`);
  expect(result.outputs[0]?.fragment).toHaveProperty(
    "services.web.build.dockerfile_inline",
    [
      "FROM alpine",
      'COPY ["first.txt","/etc/example/"]',
      'COPY ["second.txt","/etc/example/"]',
      'COPY ["assets","/var/www/assets/"]',
      'COPY ["templates","/templates/"]',
    ].join("\n"),
  );
});

test("appends a single inline context entry after the existing Dockerfile instructions", async () => {
  const result = await translate(
    `{imagefile: "FROM alpine\\nRUN mkdir -p /etc/example", context: {source: config.txt, target: /etc/example/config.txt}}`,
  );
  expect(result.outputs[0]?.fragment).toHaveProperty(
    "services.web.build.dockerfile_inline",
    'FROM alpine\nRUN mkdir -p /etc/example\nCOPY ["config.txt","/etc/example/config.txt"]',
  );
});

test("keeps a Dockerfile path in imagefile ahead of the dockerfile alias", async () => {
  const result = await translate("{imagefile: './images/Containerfile', dockerfile: Other.Dockerfile}");
  expect(result.outputs[0]?.fragment).toHaveProperty("services.web.build", {
    context: ".",
    dockerfile: "./images/Containerfile",
  });
  expect(result.diagnostics).toContainEqual(
    expect.objectContaining({ kind: "dropped", keyPath: ["services", "web", "image", "dockerfile"] }),
  );
});

test("diagnoses mount-only settings without losing the image context copy", async () => {
  const result = await translate(`{
      imagefile: alpine,
      context: [{source: ./a, dest: /file, type: bind, content: literal, contents: literal,
        include: a, includes: [b], exclude: c, excludes: [d], read_only: true, readOnly: true, scope: app}]
    }`);
  expect(result.outputs[0]?.fragment).toHaveProperty(
    "services.web.build.dockerfile_inline",
    'FROM alpine\nCOPY ["a","/file"]',
  );
  expect(
    result.diagnostics
      .filter(({ kind }) => kind === "dropped")
      .map(({ keyPath }) => keyPath.at(-1))
      .sort(),
  ).toEqual([
    "content",
    "contents",
    "exclude",
    "excludes",
    "include",
    "includes",
    "readOnly",
    "read_only",
    "scope",
    "type",
  ]);
});

test.each([
  ["{imagefile: ./Dockerfile, context: ['file:/etc/file']}", ["image", "context", 0]],
  [
    "{imagefile: alpine, context: [{source: file, target: /etc/file, instructions: RUN echo custom}]}",
    ["image", "context", 0, "instructions"],
  ],
  ["{imagefile: alpine, context: '../outside:/etc/file'}", ["image", "context"]],
  ["{imagefile: alpine, context: 'https://example.test/file'}", ["image", "context"]],
  ["{imagefile: alpine, steps: [{instructions: RUN echo hello}]}", ["image", "steps"]],
] as const)("refuses to write an image with unconverted instructions from %s", async (image, path) => {
  const result = await translate(image);
  expect(result.outputs).toEqual([]);
  expect(result.diagnostics).toContainEqual(
    expect.objectContaining({
      kind: "unsupported",
      sourceId: ".lando.yml",
      keyPath: ["services", "web", ...path],
      span: expect.any(Object),
    }),
  );
});
