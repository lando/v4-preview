# Historical opt-in QuickJS proof

For installed plugins see the [revision 3 guide](../README.md). The native
build uses `build-product.sh` and the CLI worker, not this proof host.

This Linux x86-64 test host executes one reviewed JavaScript expression.
It has its own Blood program root and FFI declaration. The shipping SDK has
no dependency on it, its compiled allowlist is empty and no production route
selects it. Do not use this program to evaluate third-party packages.

## Reproduce locally

Use Python 3.12 and PyYAML 6.0.3, the SDK's pinned Blood 0.0.26 release and
notices, Clang 19, ar, cc, readelf and Bash. Supply the already built local
reference and source from [acceptance](../../acceptance/README.md) at
`48d4e918701ed311fcef13826167c09619fdc4f2`. Use the prototype's existing
[QuickJS archive pin](../../../prototypes/blood/plugin/prepare.sh), revision
`f0fd61a8dcbd85ab6cacd6fb48bef919c0bb6930`, archive SHA-256
`d7a3db3e6713b6a379b1a4b982d849fef71138f808c184633a2ed5d8250c2890`.
The verifier accepts local inputs only. Run in an isolated Linux build
environment without credentials, personal data or provider sockets.

From this directory run

```sh
out=$(mktemp -d)/runtime
python3 -B verify.py --quickjs "$archive" --source "$lab/source" \
  --baseline "$lab/reference/lando" --out "$out"
"$out/proof" demo:greet Ada
"$out/proof" demo:manifest provider acme
```

Omit `--out` to discard both builds. The optional destination must be new.
The verifier assembles private temporary program roots and checks the
manifest and source bytes before embedding. Building the directory directly
does not produce the generated pins or engine archive.

## What crosses the boundary

The test host selects `scaffold-demo` literally. The v1 manifest declares
two commands, three contribution mappings, a source digest and no
capabilities. The exact manifest digest is pinned independently in
`verify.py`. A one-byte change in either input fails the build. These
integrity checks assume a trusted build and convey no authorization.

Blood decodes the compiled manifest, checks the selected identity and command
collisions, then maps validated argv to one operation and a bounded ASCII
string. Only actions 1 and 2 are reachable from the CLI. Each invocation
creates a fresh QuickJS runtime. The JS expression receives a frozen object
with only `api: 1`, the operation number and the value. There is no runtime
source, module loader, quickjs-libc, native host callback, asynchronous
job pump or external package path. The engine needs its eval intrinsic to
compile the pinned expression. No argument is evaluated as source.

The bridge accepts 1–64 input bytes and returns at most 256 bytes. The
runtime allocation limit is 8 MiB and the stack limit is 256 KiB.
Cooperative interruption checks a 20 ms thread CPU deadline and a 250 ms
monotonic deadline. Clock failures refuse the call. Native work between
interrupts may overrun a deadline. These are VM limits within the host
process, not a hard process budget or proof of sandbox security. No
untrusted execution, policy selection, persistence or trust changes are
supported. Test-only operations exercise an exception, busy loop, rejected
16 MiB allocation, excessive output, pending job and non-string result.

## Template integration boundary

`demo:manifest VARIANT NAMESPACE` projects only the inert `plugin.yaml` of
the bundled plugin scaffold. The package and description are fixed synthetic
answers. Namespaces are 1–32 lowercase ASCII letters, digits or hyphens,
starting with a letter. JS computes a contribution and Blood checks its
canonical form, exact declared kind and expected ID before rendering.

| Variant | Allowed output |
| --- | --- |
| service-type | serviceTypes with NAMESPACE-example |
| provider | providers with NAMESPACE-example |
| template-engine | templateEngines with NAMESPACE-example |
| bare, tooling-engine, route-filter, config-translator, recipe | No contribution |

The emitted API 4 field and source entry are literal reference data. No code
is loaded from them. The fixture checks all eight manifests against SHA-256
and byte length in compiled `create plugin --dry-run` plans. It also checks
the prototype greeting and exact refusal diagnostics. No destination is
created by these plans.

For a future authoring kit, keep template questions, consent, path checks
and atomic publication with the template owner. Exchange validated answers
and inert typed contributions at the SDK boundary. Legacy source generation,
dependency archives, SDK identity verification, installation and any real
loading policy need their own acceptance gates. Existing authors should
keep using the current kit. This fixture supplies no migration of arbitrary
API 4 handlers or executable templates.

## Measurement

The native-only control shares the decoder, registration, validation and
renderer. It projects the expected contribution directly and is never an
engine fallback. The verifier builds both release executables, checks
identical outputs, counts every regular file and lists ELF dependencies.
It includes Blood's three notices in each install plus the QuickJS MIT
license and additional source copyright lines in the JS install. System
libraries, compilers, source trees and caches are outside the install.
Gzip-9 sums separately compressed files. The prototype launcher alternates
order for three warmups and 50 fresh processes per case and binary, using
warm filesystem caches. Percentiles include launch, registration, execution
and teardown. Deltas compare percentiles and are sensitive to machine load.

One Linux x86-64 run with the above pins and Clang 19 produced these
fixture measurements. Re-run on the target host before setting any budget.

| Install | Executable bytes | Notices | Total bytes | Gzip-9 bytes | ELF dependencies |
| --- | ---: | ---: | ---: | ---: | --- |
| Blood control | 342,344 | 30,950 | 373,294 | 156,518 | libc.so.6 |
| Blood + QuickJS | 948,688 | 32,461 | 981,149 | 444,969 | libc.so.6, libm.so.6 |

| Case | Control p50 / p95 ms | QuickJS p50 / p95 ms | Added median ms | QuickJS peak RSS p50 KiB |
| --- | ---: | ---: | ---: | ---: |
| Greeting | 1.521 / 3.892 | 2.148 / 4.576 | 0.628 | 1,744 |
| Provider manifest | 1.656 / 2.392 | 2.076 / 2.976 | 0.421 | 1,780 |

The full product does not include this engine. These figures measure the
increment in the two synthetic hosts, including the bridge and JS payload.
