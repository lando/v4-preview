import { expect, test } from "bun:test";
import type { PublishRefusal } from "@lando/sdk/errors";
import { classifyPublishRefusal } from "../src/publish-refusal.ts";

const pinned = new Set([80, 443]);

test.each([
  {
    name: "rootlessport privileged port and engine threshold",
    body: "rootlessport cannot expose privileged port 80, you can add 'net.ipv4.ip_unprivileged_port_start=80' to /etc/sysctl.conf (currently 1024), or choose a larger port number (>= 1024): listen tcp 0.0.0.0:80: bind: permission denied",
    expected: { reason: "permission-denied", hostPorts: [80], unprivilegedPortStart: 1024 },
  },
  {
    name: "pasta permission denial",
    body: "pasta failed with exit code 1:\nCan't run AVX2 build, using non-AVX2 version: No such file or directory\nListen failed for HOST TCP port 0.0.0.0/80: Permission denied\nCouldn't listen on requested ports\n",
    expected: { reason: "permission-denied", hostPorts: [80] },
  },
  {
    name: "generic address permission denial",
    body: "listen udp6 [::]:443: bind: permission denied",
    expected: { reason: "permission-denied", hostPorts: [443] },
  },
  {
    name: "rootlessport occupation",
    body: "rootlessport listen tcp 127.0.0.1:443: bind: address already in use",
    expected: { reason: "occupied", hostPorts: [443] },
  },
  {
    name: "pasta occupation in raw response JSON",
    body: JSON.stringify({
      message:
        "pasta failed with exit code 1:\nCan't run AVX2 build, using non-AVX2 version: No such file or directory\nListen failed for HOST TCP port 127.0.0.1/443: Address already in use\nCouldn't listen on requested ports\n",
    }),
    expected: { reason: "occupied", hostPorts: [443] },
  },
  {
    name: "Docker allocator occupation",
    body: "Bind for 0.0.0.0:80 failed: port is already allocated",
    expected: { reason: "occupied", hostPorts: [80] },
  },
  {
    name: "Docker 28 direct socket occupation",
    body: "failed to set up container networking: driver failed programming external connectivity on endpoint lando-web (3c894efb6633): failed to bind host port 127.0.0.1:443/tcp: address already in use",
    expected: { reason: "occupied", hostPorts: [443] },
  },
  {
    name: "Moby direct socket occupation with a different container port",
    body: "failed to bind host port for 127.0.0.1:443:172.17.0.2:80/tcp: address already in use",
    expected: { reason: "occupied", hostPorts: [443] },
  },
  {
    name: "multiple and repeated reports including an unpinned port",
    body: "listen tcp 127.0.0.1:443: bind: address already in use\nlisten tcp 127.0.0.1:80: bind: address already in use\nlisten tcp 127.0.0.1:443: bind: address already in use\nlisten tcp 127.0.0.1:8080: bind: address already in use",
    expected: { reason: "occupied", hostPorts: [80, 443] },
  },
  {
    name: "an unpinned port",
    body: "rootlessport listen tcp 0.0.0.0:8080: bind: address already in use",
    expected: undefined,
  },
  {
    name: "an unrelated nftables permission denial mentioning a pinned port",
    body: 'nftables error: unable to execute "nft" for port 80: Permission denied',
    expected: undefined,
  },
] satisfies readonly {
  readonly name: string;
  readonly body: string;
  readonly expected: PublishRefusal | undefined;
}[])("classifies only pinned publication evidence: $name", ({ body, expected }) => {
  expect(classifyPublishRefusal(body, pinned)).toEqual(expected);
});
