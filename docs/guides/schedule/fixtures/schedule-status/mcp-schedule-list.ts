// Calls schedule:list through `lando mcp` and prints the tools/call reply line.
const lando = process.env.LANDO_SCENARIO_E2E_BINARY ?? process.execPath;
const child = Bun.spawn([lando, "mcp"], {
  env: { ...process.env, BUN_BE_BUN: undefined, LANDO_DISALLOW_BUN_BE_BUN_REENTRY: undefined },
  stdin: "pipe",
  stdout: "pipe",
  stderr: "inherit",
});
const reader = child.stdout.pipeThrough(new TextDecoderStream()).getReader();
let received = "";

const send = (message: object) => {
  child.stdin.write(`${JSON.stringify(message)}\n`);
  child.stdin.flush();
};

const reply = async (id: number): Promise<string> => {
  while (true) {
    const line = received
      .split("\n")
      .slice(0, -1)
      .find((candidate) => JSON.parse(candidate).id === id);
    if (line !== undefined) return line;
    const next = await reader.read();
    if (next.done) throw new Error(`lando mcp ended before replying to request ${id}`);
    received += next.value;
  }
};

send({
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "schedule-guide", version: "1.0.0" },
  },
});
await reply(1);
send({ jsonrpc: "2.0", method: "notifications/initialized" });
send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "schedule:list", arguments: {} } });
console.log(await reply(2));
child.stdin.end();
process.exit(await child.exited);

export {};
