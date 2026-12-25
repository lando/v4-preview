package main

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"
)

var scheduleZoneInstant = time.Date(2026, time.January, 15, 12, 0, 0, 0, time.UTC)

func scheduleZoneOffset(zone *time.Location) int {
	_, offset := scheduleZoneInstant.In(zone).Zone()
	return offset
}

// writeImageZone stands in for an image's zone database entry name, holding
// the embedded data of the zone from.
func writeImageZone(t *testing.T, dir, name, from string) {
	t.Helper()
	data, found, err := embeddedScheduleZone(from)
	if err != nil || !found {
		t.Fatalf("embedded %s: found=%v err=%v", from, found, err)
	}
	path := filepath.Join(dir, name)
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, data, 0o644); err != nil {
		t.Fatal(err)
	}
}

func TestScheduleZoneLoadsOnlyExactNames(t *testing.T) {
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
		{"../zoneinfo.zip", 0, false},
		{"/etc/localtime", 0, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			zone, err := loadScheduleZoneFrom(tc.name, []string{t.TempDir()})
			if !tc.known {
				if !errors.Is(err, errScheduleZoneUnknown) {
					t.Fatalf("err = %v, want unknown zone", err)
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			if offset := scheduleZoneOffset(zone); offset != tc.offset {
				t.Fatalf("offset = %d, want %d", offset, tc.offset)
			}
		})
	}
}

func TestScheduleZonePrefersTheEmbeddedDataOverTheImages(t *testing.T) {
	image := t.TempDir()
	writeImageZone(t, image, "America/Chicago", "Asia/Kolkata")
	zone, err := loadScheduleZoneFrom("America/Chicago", []string{image})
	if err != nil {
		t.Fatal(err)
	}
	if offset := scheduleZoneOffset(zone); offset != -6*3600 {
		t.Fatalf("offset = %d, want the embedded America/Chicago", offset)
	}
}

func TestScheduleZoneFallsBackToTheImageForANameTheEmbeddedDataLacks(t *testing.T) {
	empty, image := t.TempDir(), t.TempDir()
	writeImageZone(t, image, "Lando/Test_Zone", "Asia/Kolkata")
	zone, err := loadScheduleZoneFrom("Lando/Test_Zone", []string{empty, image})
	if err != nil {
		t.Fatal(err)
	}
	if offset := scheduleZoneOffset(zone); offset != 5*3600+1800 || zone.String() != "Lando/Test_Zone" {
		t.Fatalf("zone = %s offset = %d, want the image's Lando/Test_Zone", zone, offset)
	}
}
