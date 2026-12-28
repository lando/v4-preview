(function fixture(host, action, value) {
  "use strict";
  if (host.api !== 1 || !Object.isFrozen(host) || Object.keys(host).length !== 1)
    throw new Error("Unexpected host");
  if (typeof process !== "undefined" || typeof Bun !== "undefined" ||
      typeof require !== "undefined" || typeof fetch !== "undefined" ||
      typeof os !== "undefined" || typeof std !== "undefined" ||
      typeof WebSocket !== "undefined" || typeof XMLHttpRequest !== "undefined")
    throw new Error("Unexpected ambient API");
  switch (action) {
    case 1: return "Hello, " + value + "!";
    case 2: {
      const [variant, namespace] = value.split(":");
      const kind = {
        "service-type": "serviceTypes",
        "provider": "providers",
        "template-engine": "templateEngines",
      }[variant];
      return JSON.stringify({kind: kind || "", id: kind ? namespace + "-example" : ""});
    }
    // Only the native test suite can select these fault cases.
    case 3: throw new Error("Synthetic exception");
    case 4: for (;;) {}
    case 5: return String(new ArrayBuffer(16 * 1024 * 1024).byteLength);
    case 6: return "x".repeat(257);
    case 7: Promise.resolve().then(() => {}); return "queued";
    case 8: return 42;
    default: throw new Error("Unknown operation");
  }
})
