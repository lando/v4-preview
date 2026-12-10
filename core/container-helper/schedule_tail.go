package main

import "sync"

// scheduleTailBytes bounds what the record keeps of each stream of a run. The
// host redacts the whole tail before it shows any of it.
const scheduleTailBytes = 4096

// scheduleTail keeps the last scheduleTailBytes written to it. A stream's
// relay may still write after the run settles, so access is locked.
type scheduleTail struct {
	mu      sync.Mutex
	data    []byte
	written int64
}

func (tail *scheduleTail) Write(p []byte) (int, error) {
	tail.mu.Lock()
	defer tail.mu.Unlock()
	tail.written += int64(len(p))
	if len(p) >= scheduleTailBytes {
		tail.data = append(tail.data[:0], p[len(p)-scheduleTailBytes:]...)
		return len(p), nil
	}
	tail.data = append(tail.data, p...)
	if excess := len(tail.data) - scheduleTailBytes; excess > 0 {
		tail.data = append(tail.data[:0], tail.data[excess:]...)
	}
	return len(p), nil
}

// snapshot returns the kept bytes and whether they miss the stream's beginning.
func (tail *scheduleTail) snapshot() (string, bool) {
	tail.mu.Lock()
	defer tail.mu.Unlock()
	return string(tail.data), tail.written > int64(len(tail.data))
}
