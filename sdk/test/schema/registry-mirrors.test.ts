import { describe, expect, test } from "bun:test";
import { GlobalConfig, GlobalConfigView, validationIssuesFromCause } from "@lando/sdk/schema";
import { Result, Schema } from "effect";

const decode = (registryMirrors: unknown) =>
  Schema.decodeUnknownResult(GlobalConfig)({ registryMirrors }, { errors: "all", reportInput: false });

const issuesOf = (registryMirrors: unknown) => {
  const decoded = decode(registryMirrors);
  if (Result.isSuccess(decoded)) return [];
  return validationIssuesFromCause(decoded.failure, {
    input: { registryMirrors },
    renamedKeys: "config",
  }).map(({ path, kind, message }) => ({ path, kind, message }));
};

describe("registryMirrors", () => {
  test("keeps registries and the order of their mirrors, in the public view too", () => {
    const registryMirrors = {
      "docker.io": ["mirror.gcr.io", "registry.corp.example:5000/dockerhub", "http://10.0.0.5:5000"],
      "registry.example.com:5000": ["https://cache.example.com/a/b_c"],
      "localhost:5000": ["cache:5000"],
    };
    const config = Schema.decodeUnknownSync(GlobalConfig)({ registryMirrors });
    expect(config.registryMirrors).toEqual(registryMirrors);
    expect(Schema.encodeSync(GlobalConfigView)(config).registryMirrors).toEqual(registryMirrors);
  });

  test.each(["index.docker.io", "registry-1.docker.io"])("sends %s to docker.io", (host) => {
    expect(issuesOf({ [host]: ["mirror.gcr.io"] })).toEqual([
      {
        path: ["registryMirrors", host],
        kind: "key-name",
        message: expect.stringContaining("Write docker.io"),
      },
    ]);
  });

  test.each(["dockerhub", "https://docker.io", "docker.io/library", "Docker.io", ""])(
    "refuses the registry name %p and shows one that works",
    (host) => {
      expect(issuesOf({ [host]: ["mirror.gcr.io"] })).toEqual([
        {
          path: ["registryMirrors", host],
          kind: "key-name",
          message: expect.stringContaining("docker.io, ghcr.io"),
        },
      ]);
    },
  );

  test.each([
    "mirror",
    "ftp://mirror.gcr.io",
    "https://user:secret@mirror.example.com",
    "mirror.gcr.io/",
    "mirror.gcr.io/library/nginx:latest",
    "mirror.gcr.io?x=1",
    "mirror.gcr.io\n",
  ])("refuses the mirror %p without repeating it", (mirror) => {
    const [issue, ...rest] = issuesOf({ "docker.io": [mirror] });
    expect(rest).toEqual([]);
    expect(issue?.path).toEqual(["registryMirrors", "docker.io", 0]);
    expect(issue?.kind).toBe("value");
    expect(issue?.message).toContain("mirror.gcr.io or registry.example.com:5000/dockerhub");
    expect(issue?.message).not.toContain("secret");
  });

  test("asks for a mirror when a registry lists none", () => {
    expect(issuesOf({ "docker.io": [] })).toEqual([
      {
        path: ["registryMirrors", "docker.io"],
        kind: "value",
        message: expect.stringContaining("at least one mirror"),
      },
    ]);
  });
});
