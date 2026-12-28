/**
 * Version-pinned general-purpose CLI image for one-shot tool execution.
 * Pinned to an exact Debian 12 point release and its immutable multi-platform
 * index digest; never a floating tag. Renovate updates both within Debian 12.
 * A Debian family change is a deliberate compatibility decision.
 */
export const TOOLBOX_IMAGE =
  "debian:12.15-slim@sha256:8fc23199a66929a35c183c2592c022cd5a99f07fd512fc0e1b9cee4b7329fe2c";
