import type { PrivateGroupHost } from "@lando/paths/private-group";

export const passwd = [
  "root:x:0:0:root:/root:/bin/bash",
  "ada:x:1000:1000:Ada:/home/ada:/bin/bash",
  "grace:x:1001:1001:Grace:/home/grace:/bin/bash",
  "shared:x:1002:100:Shared:/home/shared:/bin/bash",
].join("\n");
export const group = ["root:x:0:", "ada:x:1000:", "grace:x:1001:", "users:x:100:"].join("\n");

/** A host whose account database is exactly these local files; no `getent` exists. */
export const localHost = (passwdText = passwd, groupText = group): PrivateGroupHost => ({
  exists: () => false,
  run: () => undefined,
  readPasswd: () => passwdText,
  readGroup: () => groupText,
});

/** A host answering through `getent`, keyed by the argv after the binary. */
export const getentHost = (answers: Readonly<Record<string, string | undefined>>): PrivateGroupHost => ({
  exists: (path) => path === "/usr/bin/getent",
  run: (argv) => answers[argv.slice(1).join(" ")],
  readPasswd: () => {
    throw new Error("local files must not second-guess getent");
  },
  readGroup: () => {
    throw new Error("local files must not second-guess getent");
  },
});

export const unprovenHost = (): PrivateGroupHost => ({
  exists: () => false,
  run: () => undefined,
  readPasswd: () => undefined,
  readGroup: () => undefined,
});
