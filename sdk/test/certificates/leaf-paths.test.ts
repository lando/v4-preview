import { expect, test } from "bun:test";
import { SERVICE_LEAF_CERTIFICATE_DIR, serviceLeafCertificatePaths } from "@lando/sdk/certificates";

test.each([
  ["an ordinary service name", "cache", "cache"],
  ["dots inside a service name", "web.app.internal", "web%2Eapp%2Einternal"],
  ["characters outside the safe set", "../outside", "%2E%2E%2Foutside"],
] as const)("derives the container leaf pair for %s", (_label, serviceName, file) => {
  expect(SERVICE_LEAF_CERTIFICATE_DIR).toBe("/etc/lando/certs/leaf");
  expect(serviceLeafCertificatePaths(serviceName)).toEqual({
    certPath: `/etc/lando/certs/leaf/${file}.crt`,
    keyPath: `/etc/lando/certs/leaf/${file}.key`,
  });
});

test("gives services distinct leaf paths and repeats the same paths for one name", () => {
  expect(serviceLeafCertificatePaths("web")).toEqual(serviceLeafCertificatePaths("web"));
  expect(serviceLeafCertificatePaths("web").keyPath).not.toBe(serviceLeafCertificatePaths("Web").keyPath);
});
