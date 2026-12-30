# Plan wire policy

Generate from the SDK with `bun native/plan/check-generated.ts --write`.
`bun run codegen:check` compares fresh output with the tracked Blood files.
The native test gate does not need Bun.

- Closed records reject unknown and duplicate keys. Typed record maps retain
  insertion order. Extension data and provenance are open, as in the SDK.
- Optional wire keys keep their omission, including the SDK defaults `2`
  (route priority), `data` (store kind), `false` (file log options), and `warn`
  (deprecation severity). An inspector can distinguish a historical omission
  from an explicitly written default. The decoder validates environment
  descriptors but does not coalesce their text parts as the SDK does; this
  preserves the wire value read by non-executing clients.
- `reviewed-filters.json` inventories SDK filter nodes without JSON Schema
  annotations. The generator refuses unreviewed changes to that inventory.
  The Git locator grammar is delegated to source acquisition; the typed build
  extension is data, not authority to use a locator.
- `PortablePath` and `AbsolutePath` are string brands, not SDK JSON
  validators. Admission requires non-root absolute mount destinations, as
  the SDK planner's container-destination policy does. It does not apply that
  rule to values with different semantics, such as an event working directory
  or a file sync target at the volume root.
- The SDK's wire schema permits incomplete probe payloads and arbitrary route
  index numbers. Native probe and port types apply the provider's lowering
  rules at decode, and admission checks route indexes against the app's route
  array. `kind: none` does not schedule a probe, and its otherwise-unused
  fields remain inspectable. Native does not require a primary service.
- The SDK's numeric-last-label and TLS wildcard rules belong to planning, not
  persisted route shape. This package checks the wire hostname grammar and
  certificate identities but does not re-plan the route.
