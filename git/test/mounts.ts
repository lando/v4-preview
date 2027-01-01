import { spyOn } from "bun:test";
import * as fs from "node:fs/promises";

/** What Linux writes for a bind mount: the mount point is the fifth field. */
const line = (path: string, at: number) =>
  `${600 + at} 543 8:48 /srv/data ${path.replaceAll("\\", "\\134").replaceAll(" ", "\\040")} rw,relatime shared:1 - ext4 /dev/sdd rw`;

const system = [
  "543 482 8:48 / / rw,relatime shared:1 - ext4 /dev/sdd rw,discard,errors=remount-ro,data=ordered",
  "577 543 0:64 / /proc rw,nosuid,nodev,noexec,noatime shared:13 - proc proc rw",
];

/** Runs with these mounts in the kernel's list, or without a list, as on macOS. */
export const withMounts = async <A>(mounts: readonly string[] | "no list", use: () => Promise<A>) => {
  const read = fs.readFile;
  const spy = spyOn(fs, "readFile").mockImplementation(((...args: Parameters<typeof fs.readFile>) => {
    if (args[0] !== "/proc/self/mountinfo") return read(...args);
    return mounts === "no list"
      ? Promise.reject(Object.assign(new Error("no such file"), { code: "ENOENT" }))
      : Promise.resolve(`${[...system, ...mounts.map(line)].join("\n")}\n`);
  }) as typeof fs.readFile);
  try {
    return await use();
  } finally {
    spy.mockRestore();
  }
};
