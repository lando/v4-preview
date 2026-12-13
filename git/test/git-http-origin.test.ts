import { expect, test } from "bun:test";
import { type GitHttpClient, makeBundledGitTransport } from "../src/git-http.ts";

test("bundled Git normalizes trailing separator before smart discovery", async () => {
  const paths: string[] = [];
  const http: GitHttpClient = (_signal, run) =>
    run(async ({ url }) => {
      paths.push(new URL(url).pathname);
      return {
        url,
        statusCode: 404,
        statusMessage: "",
        headers: {},
        body: { async *[Symbol.asyncIterator]() {} },
      };
    });
  await expect(
    makeBundledGitTransport(http).resolve({ url: "https://example.test/repo.git/" }),
  ).rejects.toMatchObject({
    kind: "not-found",
    message: "Git server returned HTTP 404.",
  });
  expect(paths).toEqual(["/repo.git/info/refs"]);
});
