package main

import (
	"errors"
	"testing"
	"time"
)

func TestScheduleZoneLoadsOnlyExactEmbeddedNames(t *testing.T) {
	instant := time.Date(2026, time.January, 15, 12, 0, 0, 0, time.UTC)
	for _, tc := range []struct {
		name   string
		offset int
		known  bool
	}{
		{"UTC", 0, true},
		{"America/Chicago", -6 * 3600, true},
		{"Asia/Kolkata", 5*3600 + 1800, true},
		{"america/chicago", 0, false},
		{"Local", 0, false},
		{"Mars/Olympus_Mons", 0, false},
		{"", 0, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			zone, err := loadScheduleZone(tc.name)
			if !tc.known {
				if !errors.Is(err, errScheduleZoneUnknown) {
					t.Fatalf("err = %v, want unknown zone", err)
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			if _, offset := instant.In(zone).Zone(); offset != tc.offset {
				t.Fatalf("offset = %d, want %d", offset, tc.offset)
			}
		})
	}
}
