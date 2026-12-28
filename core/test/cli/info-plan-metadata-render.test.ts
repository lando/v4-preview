import { expect, test } from "bun:test";
import { stripAnsi } from "@lando/renderer/console-layout";
import { PortablePath } from "@lando/sdk/schema";
import { buildInfoSummary, renderInfoAppResult } from "../../src/cli/commands/info-render.ts";
import { decorated, result, service } from "./info-storage-fixtures.ts";
import { docSections, sectionRows } from "./ui-document-test-helpers.ts";

test("shows artifact and user on both human surfaces while keeping the TSV base columns", () => {
  const info = result(
    service("web", undefined, {
      artifact: { kind: "ref", ref: "node:22-alpine", digest: "sha256:example" },
      user: "node",
    }),
  );
  const fields = sectionRows(docSections(buildInfoSummary(info))[0])[0]?.fields;
  expect(fields).toContainEqual({ label: "artifact", value: "node:22-alpine (sha256:example)" });
  expect(fields).toContainEqual({ label: "user", value: "node" });

  const summary = stripAnsi(renderInfoAppResult(info, decorated(160)));
  expect(summary).toContain("node:22-alpine (sha256:example)");
  expect(summary).toContain("node");

  const plain = renderInfoAppResult(info);
  expect(plain.split("\n")[1]).toBe("service\tstate\tHost\tApp Network");
  expect(plain).toContain("web\tartifact\tnode:22-alpine (sha256:example)");
  expect(plain).toContain("web\tuser\tnode");
  expect(plain.split("\n").filter((line) => line.startsWith("web\trunning\t"))).toHaveLength(1);
});

test.each([
  ["www-data (project user)", { source: "project-user", user: "www-data" }],
  ["root (user)", { source: "user", user: "root" }],
  ["image default", { source: "image" }],
] as const)("shows process user %s on both human surfaces", (expected, processUser) => {
  const info = result(service("web", undefined, { processUser }));
  const fields = sectionRows(docSections(buildInfoSummary(info))[0])[0]?.fields;
  expect(fields).toContainEqual({ label: "process user", value: expected });

  expect(stripAnsi(renderInfoAppResult(info, decorated(160)))).toContain(expected);
  expect(renderInfoAppResult(info)).toContain(`web\tprocess user\t${expected}`);
});

test("shows each secret file's path, name, and kind of source on both human surfaces", () => {
  const info = result(
    service("web", undefined, {
      secretFiles: [
        { target: PortablePath.make("/run/secrets/api"), name: "api", source: "content" },
        { target: PortablePath.make("/etc/cert.pem"), name: "cert", source: "file" },
      ],
    }),
  );
  const fields = sectionRows(docSections(buildInfoSummary(info))[0])[0]?.fields;
  expect(fields?.filter(({ label }) => label === "secret file").map(({ value }) => value)).toEqual([
    "/run/secrets/api (api, from content)",
    "/etc/cert.pem (cert, from a host file)",
  ]);
  expect(renderInfoAppResult(info)).toContain("web\tsecret file\t/etc/cert.pem (cert, from a host file)");
});

test("escapes control characters in artifact, user, and process user details", () => {
  const info = result(
    service("web", undefined, {
      artifact: { kind: "ref", ref: "node\tforged\nrow\u001b[31m" },
      user: "node\tforged\nrow\u001b[31m",
      processUser: { source: "user", user: "node\tforged\nrow\u001b[31m" },
    }),
  );
  for (const text of [renderInfoAppResult(info), stripAnsi(renderInfoAppResult(info, decorated(160)))]) {
    expect(text).not.toContain("\u001b");
    expect(text).not.toContain("forged\nrow");
    expect(text).not.toContain("forged\t");
  }
});

test("shows the service URL as its own field and detail row", () => {
  const info = result(service("web", undefined, { url: "https://web.demo.lndo.site:38443/api" }));
  expect(sectionRows(docSections(buildInfoSummary(info))[0])[0]?.fields).toContainEqual({
    label: "URL",
    value: "https://web.demo.lndo.site:38443/api",
  });
  const plain = renderInfoAppResult(info);
  expect(plain).toContain("web\turl\thttps://web.demo.lndo.site:38443/api");
  expect(plain.split("\n")[1]).toBe("service\tstate\tHost\tApp Network");
});
