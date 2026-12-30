({ command, args }) => {
  const text = `${command}: Hello ${args[0] || "world"}`;
  return { kind: "result", result: text, text };
};
