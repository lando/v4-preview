({ command, inputs }) => {
  if (command === "garden:version") {
    return { kind: "result", text: inputs.nginx.stderr.trim(), result: inputs.nginx };
  }
  const version = inputs.release.trim();
  if (!version) {
    return {
      kind: "failure",
      code: "empty-release",
      message: "Missing release.",
      remediation: "Set release.txt.",
    };
  }
  return { kind: "result", text: `${inputs.project.name}: ${version}`, result: { ...inputs.project, version } };
};
