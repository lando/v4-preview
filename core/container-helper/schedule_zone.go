package main

import (
	"archive/zip"
	"bytes"
	_ "embed"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"time"
)

// Timing uses this zone data first, copied from the builder's
// $GOROOT/lib/time/zoneinfo.zip by scripts/build-container-helper.ts, so a job
// fires at the same instants in every image for every zone it knows.
//
//go:embed zoneinfo.zip
var scheduleZoneData []byte

// scheduleImageZoneDirs are the image's zone database locations Go's time
// package searches on Unix, consulted only for a name the embedded data lacks.
// ZONEINFO and "Local" are deliberately not honored: the zone is the one named.
var scheduleImageZoneDirs = []string{"/usr/share/zoneinfo", "/usr/share/lib/zoneinfo", "/usr/lib/locale/TZ", "/etc/zoneinfo"}

var errScheduleZoneUnknown = errors.New("is unknown to this Lando's built-in zone data and to the image's zone database; set TZ to a canonical IANA zone name such as America/Chicago")

func loadScheduleZone(name string) (*time.Location, error) {
	return loadScheduleZoneFrom(name, scheduleImageZoneDirs)
}

// loadScheduleZoneFrom loads name from the embedded data, else from the first
// of imageDirs that has it. It never substitutes another zone.
func loadScheduleZoneFrom(name string, imageDirs []string) (*time.Location, error) {
	if !filepath.IsLocal(name) || filepath.Clean(name) != name {
		return nil, fmt.Errorf("%s %w", name, errScheduleZoneUnknown)
	}
	data, found, err := embeddedScheduleZone(name)
	if err != nil {
		return nil, err
	}
	for index := 0; !found && index < len(imageDirs); index++ {
		data, err = os.ReadFile(filepath.Join(imageDirs[index], name))
		found = err == nil
	}
	if !found {
		return nil, fmt.Errorf("%s %w", name, errScheduleZoneUnknown)
	}
	zone, err := time.LoadLocationFromTZData(name, data)
	if err != nil {
		return nil, fmt.Errorf("%s: %w", name, err)
	}
	return zone, nil
}

func embeddedScheduleZone(name string) ([]byte, bool, error) {
	archive, err := zip.NewReader(bytes.NewReader(scheduleZoneData), int64(len(scheduleZoneData)))
	if err != nil {
		return nil, false, fmt.Errorf("zone data: %w", err)
	}
	for _, file := range archive.File {
		if file.Name != name {
			continue
		}
		reader, err := file.Open()
		if err != nil {
			return nil, false, fmt.Errorf("zone %s: %w", name, err)
		}
		data, err := io.ReadAll(reader)
		reader.Close()
		if err != nil {
			return nil, false, fmt.Errorf("zone %s: %w", name, err)
		}
		return data, true, nil
	}
	return nil, false, nil
}

const scheduleDayMillis = 24 * 60 * 60 * 1000

// scheduleWallResolution chooses an instant for a repeated wall time.
// Compatible takes the first pass and later the second; a wall time inside
// a gap resolves with the offset before the transition under both.
type scheduleWallResolution int

const (
	scheduleResolveCompatible scheduleWallResolution = iota
	scheduleResolveLater
)

func scheduleOffsetMillis(zone *time.Location, epochMillis int64) int64 {
	_, offset := time.UnixMilli(epochMillis).In(zone).Zone()
	return int64(offset) * 1000
}

func scheduleWallMillis(zone *time.Location, epochMillis int64) int64 {
	return epochMillis + scheduleOffsetMillis(zone, epochMillis)
}

// scheduleInstantMillis ports Effect's makeZonedFromAdjusted
// (effect/src/internal/dateTime.ts): the offsets a day either side of the wall
// time stand for the one transition near it.
func scheduleInstantMillis(zone *time.Location, wall int64, resolution scheduleWallResolution) int64 {
	before := scheduleOffsetMillis(zone, wall-scheduleDayMillis)
	after := scheduleOffsetMillis(zone, wall+scheduleDayMillis)
	if before == after {
		return wall - before
	}
	if before < after {
		if scheduleOffsetMillis(zone, wall-after) == after {
			return wall - after
		}
		return wall - before
	}
	if scheduleOffsetMillis(zone, wall-before) == before {
		if resolution == scheduleResolveCompatible {
			return wall - before
		}
		if scheduleOffsetMillis(zone, wall-before+(before-after)) == before {
			return wall - before
		}
	}
	return wall - after
}
