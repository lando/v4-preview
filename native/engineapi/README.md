# engineapi

HTTP/1.1 client for local container engine endpoints (Docker API and Podman
libpod API). The trusted entry point supplies `UnixConnector.Live`; the
client uses Blood's `std.sys.Net` and `std.sys.Poll` for I/O. This path needs
neither libcurl nor a vendored HTTP parser. Framing is pure Blood and can be
tested with fragmented bytes without a socket.

## Operations

- `request(endpoint, Request)` sends a buffered request and returns status,
  headers and body.
- `open_stream(endpoint, Request)` returns a `Stream` whose `next()` yields
  decoded body chunks (Content-Length, chunked transfer encoding, or
  close-delimited). It handles interim 1xx responses and refuses an
  unsolicited protocol upgrade.
- `open_bounded_stream` also enforces a response body byte budget, including
  the declared size of a chunk before reading that chunk.
- `open_stream_upload(endpoint, Request, next, length)` streams the request body
  from a `u64 -> Option<Vec<u8>>` source with either a known `Content-Length` or
  `Transfer-Encoding: chunked` (`length == .None`), then returns the response
  stream. If the engine answers and closes while the body is still being sent,
  the engine response wins over the write failure.
- `request_upload` is the buffered-response variant of the same upload.
- `open_duplex` sends an upgrade request and returns a `Duplex` for exec attach:
  `write` sends stdin bytes, `end_stdin` half-closes write, `read_some(wait_ms)`
  returns decoded data (Docker multiplex headers are not stripped), and `close`
  releases the connection.
- `Multiplexer` decodes Docker's 8-byte stdout/stderr stream framing, choosing
  raw mode for TTY or unframed log output.
- `build_path(segments)` and `path_with_query(base, params)` percent-encode
  every segment and query value. Callers never interpolate names into paths.

## Control and cancellation

`Request.control` carries two limits:

- `deadline_ms` is relative to the start of the exchange; `0` means no deadline.
  Waiting socket operations pop on the socket, the cancel descriptor, and the
  deadline. Timeout returns `Failure.Timeout`.
- `cancel_fd` is a read-end descriptor owned by the caller (a pipe, socketpair,
  or signalfd read end). Readability, EOF, or an error on it cancels the
  exchange with `Failure.Cancelled`. The HTTP client never closes it. This is
  how the CLI turns SIGINT/SIGTERM into prompt cancellation of pulls, builds,
  log follows, exec attaches, and idle streams.

The deadline starts before connect and is not reset on success. When Linux
reports a full Unix listen queue, the connector waits on the cancel descriptor
before retrying. Once connected, idle I/O waits in `std.sys.Poll`.

## Request validation

Paths must start with `/` and contain bytes 33..126 only. Header names must be
HTTP tokens, and header values, `content_type` and paths cannot carry control
characters or spaces. Validation runs before connecting and fails with
`Failure.InvalidRequest`. Malformed `Content-Length`, conflicting duplicate
lengths, `Transfer-Encoding` with `Content-Length`, and a transfer coding that
does not end in `chunked` fail with `Failure.Protocol`. A connection reset is
`Failure.Closed` rather than a clean EOF in every body mode.

## Endpoints

The Unix transport is implemented here. The `Endpoint` enum and the wire
operations in `socket.blood` are the seam a Windows named-pipe adapter replaces:
the HTTP parser and framing only ever use the connection buffer and the
read/write/wait operations.
