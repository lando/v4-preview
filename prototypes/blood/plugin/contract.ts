import declaration from "./manifest.json" with { type: "text" };

// Pin even the declaration's spelling. No duplicate keys, entry paths or grants.
const approved = '{ "api": 1, "name": "greeting", "command": "demo:greet", "capabilities": [] }';
if (declaration.trim() !== approved) throw new Error("Unapproved plugin manifest");
export const manifest = JSON.parse(approved);
