const fs = require("node:fs");
const { join } = require("node:path");

const root = process.env.LANDO_USER_CONF_ROOT;
if (!root) throw new Error("Config-read probe requires an isolated config root");
const files = [join(root, "config.yml"), join(root, "config.d", "team.yml")];
const reads = new Map(files.map((file) => [file, 0]));
fs.readFileSync = new Proxy(fs.readFileSync, {
  apply(read, receiver, args) {
    const [file] = args;
    if (reads.has(file)) reads.set(file, (reads.get(file) ?? 0) + 1);
    return Reflect.apply(read, receiver, args);
  },
});
process.on("exit", () => process.stderr.write(JSON.stringify([...reads.values()])));
