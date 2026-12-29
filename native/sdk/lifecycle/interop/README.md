# Static command handler experiment

For reviewed builtins, compile a separate Blood workspace package per handler
and bind each operation at build time. Keep the linear session, registration,
input checks, rendering, diagnostics and cancellation with the SDK. Give the
handler a small domain-specific request and validate its answer against that
request. Adding or upgrading a handler requires rebuilding the host. Keep
installed packages on the separate metadata path until an execution policy
and isolation model exist.

## What runs

From this directory, with the same pinned local inputs as [lifecycle](../README.md),
run the following on Linux x86-64.

```sh
python3 -B verify.py /path/to/clean/48d4e9187 /path/to/pinned/bun
```

The runner stages a private workspace, checks the compiler, synthetic greeting
manifest and resolver hashes, and builds both empty and admitted hosts. Only
the test probe has Env and Stdio. The SDK and resolver declare empty caps, as
do their incoming dependency edges. The resolver has no dependencies or
service parameters. The only binding is greeting / demo:greet after normal
registration and begin. No installed source or module path is accepted.

The resolver independently decodes a canonical JSON request and proposes the
unique ASCII case-insensitive prefix match. The test probe supplies `aD`.
The SDK validates the index, selects `Ada` from its own data and formats the
existing result. The reference checks the resulting envelope and exit code.
The prefix algorithm itself is new and synthetic.

```json
{"api":1,"invocation":1,"prefix":"aD","choices":["Ada","Alan","Grace","Edsger"]}
{"api":1,"invocation":1,"index":1}
```

* The request limit is 1024 bytes, with up to 16 choices and 1–32 ASCII
  letters per string. The response limit is 96 bytes. Both sides require
  exact decode/re-encode equality and V1. Invocation is a positive u64.
* Zero preserves the original spelling when the handler finds no unique
  match. The host permits only zero or a one-based matching choice. The
  handler owns the uniqueness policy. The host checks the invocation ID
  within the current synchronous call. This ID provides no authentication.
* Invalid arguments and cooperative cancellation bypass the resolver.
  A malformed response leaves the pending call intact. The fault test
  consumes it via cancel_and_close. The original probe's internal failure
  path exits 1 after init and discards that cancellation completion. A
  production route would need an explicit protocol failure diagnostic and
  terminal event before exposure.

## Why this boundary

Evidence comes from Blood 0.0.26's shipped guides and `blood build --help`.

* `guide/packages.md` documents that empty caps still allow caller-passed
  services, dbg and perf timing. The two deliberate compile failures verify
  that the SDK call site cannot provide Env or Process. Review and pin the
  entire local source. Byte limits bound this protocol, with no preemption,
  independent heap quota or sandbox for arbitrary native handlers.
* `guide/ffi.md` describes C exports with no fails, pointer/length slices,
  no slice returns and explicit trap handling. Static C integration would
  require an additional buffer and error ABI. Hot reload requires a matching
  Blood runtime and exported host symbols on ELF or Mach-O. Neither option
  supplies authority checks or isolation.
* The same guide describes wasm32 output and WASI Stdio. Emitting a guest
  still requires a separately reviewed runtime and resource controls.
  The prior [QuickJS experiment](../../runtime/README.md) has separate FFI,
  dependency and policy requirements. Neither runtime is used here.

This is source-level static composition with independent wire schemas. No
stable binary ABI, cross-language execution, legacy loader compatibility or
production activation is established. The shipping allowlist stays empty.
