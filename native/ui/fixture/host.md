# Disposable select host probe

Run `bash fixture/host.sh` from native/ui on Linux x86-64 with the UI test
toolchain. The script builds a separate Blood 0.0.26 executable in scratch,
runs it only inside private PTYs and removes the executable. The probe
package alone declares FFI access for Blood's native terminal primitives.
No host code or additional capabilities enter the UI library or CLI.

The Python driver supplies a new session, empty environment, private PTY
slave for stdin and stderr, and a pipe for the answer. It checks the exact
task frame, cursor release, replay, prompt, highlight updates and erase
bytes. The native probe checks the descriptor identities, 80×24 geometry
and fixture pixel markers. Those checks prevent accidental use in normal
terminals. They do not authenticate a caller or acquire a production
terminal lease. Never run the executable on a real terminal.

Only the three fixed synthetic labels can appear. The decoder accepts CSI
or SS3 up/down arrows with wraparound, carriage return, Ctrl+C and standalone
Escape. A 120 ms prefix timeout distinguishes Escape from a partial arrow.
An idle poll times out after 750 ms. The session accepts at most 96 bytes.
Malformed input ends the probe without an answer. It does not implement
search, editable text, choice validation, Kitty keys, paste handling,
wizard navigation, resizing, job control or execution dispatch.

The probe transfers the task viewport to the prompt before it reads any
input. Normal exits pair `term_exit_enter_raw` with `term_exit_finish_for`.
Only after successful restoration can a one-based synthetic choice number
reach stdout. The harness checks the original termios attributes after
exit and before closing either descriptor. Its 16 cases include untouched
unmarked and split terminals, accept, cancellation, timeout, malformed
input, broken answer pipe, SIGINT and SIGTERM. Signal tests verify process
status and termios restoration. They do not guarantee repaint or cursor
cleanup after a signal. No guarantee covers SIGKILL, a disconnected PTY,
arbitrary blocked writes or a real user session.

The isolated stripped executable measured 375,192 bytes on Linux x86-64.
It links a subset of UI functions, so its size cannot be added to the
full UI probe or used as an installed CLI measurement.
