import { describe, expect, test } from "bun:test";
import { landoServiceContainerName } from "@lando/sdk/schema";

import { serviceContainerName } from "../src/plan.ts";

const samples = ["web", "my/app", "my app", "user@host", "üñícode", "ok-name_1.2"] as const;

describe("serviceContainerName", () => {
  test("uses the SDK physical name for canonical and fallback inputs", () => {
    for (const slug of samples) {
      for (const service of samples) {
        const name = serviceContainerName({ slug }, service);
        expect(name).toBe(landoServiceContainerName(slug, service));
      }
    }
  });

  test("keeps the lando prefix and the separator when both parts are already safe", () => {
    expect(serviceContainerName({ slug: "myapp" }, "web")).toBe("lando-myapp--web");
  });
});

describe("scratch serviceContainerName", () => {
  test("a stamped scratch plan names containers outside the user namespace", () => {
    const slug = "scratch-shop-a1b2c3";
    const scratch = serviceContainerName(
      { slug, extensions: { "@lando/core/scratch": { id: slug } } },
      "web",
    );
    expect(scratch).not.toBe(serviceContainerName({ slug }, "web"));
    expect(scratch).toMatch(/^lando-s-scratch-shop-a1b2c3--web--[0-9a-f]{8}$/u);
  });
});
