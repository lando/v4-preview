import { expect, test } from "bun:test";
import { causePublishRefusal, taggedErrorJson } from "@lando/sdk/command-result";
import { GlobalAppError, ServiceStartError } from "@lando/sdk/errors";

const start = new ServiceStartError({
  service: "traefik",
  providerId: "podman",
  operation: "bringUp.start",
  message: "Engine refused to publish the host port.",
  remediation: "Free the port then retry.",
  publishRefusal: { reason: "occupied", hostPorts: [443] },
});

test("gets the requested service's refusal through a global app failure and JSON projection", () => {
  const error = new GlobalAppError({
    message: "Router failed.",
    remediation: "Fix the reported error.",
    cause: start,
  });

  const projected = taggedErrorJson(error);

  expect(causePublishRefusal(projected, "traefik")).toEqual({ reason: "occupied", hostPorts: [443] });
  expect(causePublishRefusal(projected, "web")).toBeUndefined();
});

test("does not treat malformed fields or a circular cause as refusal evidence", () => {
  const error = {
    _tag: "ServiceStartError",
    service: "traefik",
    publishRefusal: { reason: "occupied", hostPorts: [] },
  };
  Object.assign(error, { cause: error });

  expect(causePublishRefusal(error)).toBeUndefined();
});

test("does not invoke accessors on an untrusted refusal", () => {
  let reads = 0;
  const error = {
    _tag: "ServiceStartError",
    publishRefusal: {
      reason: "occupied",
      get hostPorts() {
        reads++;
        return [80];
      },
    },
  };

  expect(causePublishRefusal(error)).toBeUndefined();
  expect(reads).toBe(0);
});
