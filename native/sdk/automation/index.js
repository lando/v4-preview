({ kind, event, command, state, reply }) => {
  if (kind === "event") {
    const text = `${event.command} ${event.ok ? "completed" : "failed"}`;
    return { kind: "result", text, result: event };
  }
  if (command === "garden:version") {
    if (!state) return { kind: "request", request: "nginx", state: "version" };
    return { kind: "result", text: reply.stderr.trim(), result: reply };
  }
  if (!state) return { kind: "request", request: "project", state: "project" };
  if (state === "project") return { kind: "request", request: "release", state: reply };
  const version = reply.trim();
  if (!version) {
    return {
      kind: "failure",
      code: "empty-release",
      message: "Missing release.",
      remediation: "Set release.txt.",
    };
  }
  return { kind: "result", text: `${state.name}: ${version}`, result: { ...state, version } };
};
