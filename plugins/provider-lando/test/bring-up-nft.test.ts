import { expect, test } from "bun:test";
import { startFailureRemediation } from "../src/start-remediation.ts";

const missingNft =
  'netavark: nftables error: unable to execute "nft": No such file or directory (os error 2)';

test.each([
  {
    name: "container start",
    operation: "bringUp.start",
    message: "container start failed",
    details: { body: missingNft },
  },
  {
    name: "network create",
    operation: "bringUp.network",
    message: `network create failed: ${missingNft}`,
  },
  {
    name: "Traefik start with an occupied pinned port",
    operation: "bringUp.start",
    service: "traefik",
    message: "container start failed",
    details: { body: `${missingNft} 38080` },
    publishRefusal: { reason: "occupied", hostPorts: [38080] },
  },
] as const)("diagnoses missing nft during $name", (input) => {
  const remediation = startFailureRemediation(input);
  expect(remediation).toContain("lando setup");
  expect(remediation).toContain("do not set network_backend=pasta");
  expect(remediation).not.toMatch(/lando destroy|apt-get install|lando global:stop/u);
});

const start = { operation: "bringUp.start", service: "traefik", message: "Container start failed." };

test("diagnoses a privileged router publication without blaming a leftover listener", () => {
  const remediation = startFailureRemediation({
    ...start,
    message: "rootlessport cannot expose privileged port 80",
    publishRefusal: { reason: "permission-denied", hostPorts: [80] },
  });
  expect(remediation).toMatch(/router port 80.*lando setup.*lando start/u);
  expect(remediation).not.toMatch(/rootlessport|lando global:stop/u);
});

test("identifies only the occupied router port and recommends global stop", () => {
  const remediation = startFailureRemediation({
    ...start,
    publishRefusal: { reason: "occupied", hostPorts: [8443] },
  });
  expect(remediation).toContain("127.0.0.1:8443");
  expect(remediation).toContain("lando global:stop");
  expect(remediation).toContain("rootlessport");
  expect(remediation).not.toMatch(/localhost:8080|127\.0\.0\.1:8080|38080|lando destroy/u);
});

test("Windows router conflicts do not prescribe rootlessport termination", () => {
  const remediation = startFailureRemediation(
    {
      ...start,
      publishRefusal: { reason: "occupied", hostPorts: [8080] },
    },
    "win32",
  );
  expect(remediation).toContain("managed Windows Podman machine");
  expect(remediation).toContain("8080");
  expect(remediation).toContain("lando global:stop");
  expect(remediation).not.toMatch(/rootlessport|terminate/u);
});

test.each([
  { ...start, message: "rootlessport 38080: address already in use" },
  { ...start, service: "app", publishRefusal: { reason: "occupied", hostPorts: [8080] } },
] as const)("declines router remediation without typed Traefik evidence: %j", (input) => {
  expect(startFailureRemediation(input)).toBeUndefined();
});
