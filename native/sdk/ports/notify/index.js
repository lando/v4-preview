({ kind, event, config }) => {
  const eligible = [
    "app:start",
    "app:stop",
    "app:restart",
    "app:rebuild",
    "app:destroy",
    "meta:setup",
    "meta:update",
    ...config.commands,
  ];
  if (
    kind !== "command-terminal" ||
    !config.enabled ||
    event.parentInvocationId !== undefined ||
    event.durationMs < config.thresholdMs ||
    !eligible.includes(event.commandId)
  )
    return {};
  const failed = event.failureTag !== undefined;
  return {
    notification: {
      _tag: "notify.desktop",
      title: `Lando ${event.commandId} ${failed ? "failed" : "completed"}`,
      body: failed
        ? `Failed in ${event.durationMs}ms (${event.failureTag}).`
        : `Completed in ${event.durationMs}ms.`,
      urgency: failed ? "failure" : "success",
    },
  };
};
