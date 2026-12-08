package main

import (
	"strings"
	"testing"
)

func TestScheduleTailKeepsTheLastBytesOfAStream(t *testing.T) {
	for _, tc := range []struct {
		name      string
		writes    []string
		want      string
		truncated bool
	}{
		{"short stream", []string{"a\n", "b\n"}, "a\nb\n", false},
		{"exactly the limit", []string{strings.Repeat("x", scheduleTailBytes)}, strings.Repeat("x", scheduleTailBytes), false},
		{"many small writes", []string{strings.Repeat("a", 3000), strings.Repeat("b", 3000)}, strings.Repeat("a", 1096) + strings.Repeat("b", 3000), true},
		{"one large write", []string{"head", strings.Repeat("c", 5000) + "end"}, strings.Repeat("c", scheduleTailBytes-3) + "end", true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			tail := &scheduleTail{}
			for _, write := range tc.writes {
				if n, err := tail.Write([]byte(write)); n != len(write) || err != nil {
					t.Fatalf("write n=%d err=%v", n, err)
				}
			}
			got, truncated := tail.snapshot()
			if got != tc.want || truncated != tc.truncated {
				t.Fatalf("tail=%d bytes %q... truncated=%v", len(got), got[:min(len(got), 16)], truncated)
			}
		})
	}
}
