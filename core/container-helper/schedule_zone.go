package main

import (
	"archive/zip"
	"bytes"
	_ "embed"
	"errors"
	"fmt"
	"io"
	"time"
)

// Timing uses only this zone data, copied from the builder's
// $GOROOT/lib/time/zoneinfo.zip by scripts/build-container-helper.ts, so a job
// fires at the same instants in every image. time.LoadLocation would prefer
// the image's own database, which may be missing or older.
//
//go:embed zoneinfo.zip
var scheduleZoneData []byte

var errScheduleZoneUnknown = errors.New("not a time zone in the helper's zone data")

func loadScheduleZone(name string) (*time.Location, error) {
	archive, err := zip.NewReader(bytes.NewReader(scheduleZoneData), int64(len(scheduleZoneData)))
	if err != nil {
		return nil, fmt.Errorf("zone data: %w", err)
	}
	for _, file := range archive.File {
		if file.Name != name {
			continue
		}
		reader, err := file.Open()
		if err != nil {
			return nil, fmt.Errorf("zone %s: %w", name, err)
		}
		data, err := io.ReadAll(reader)
		reader.Close()
		if err != nil {
			return nil, fmt.Errorf("zone %s: %w", name, err)
		}
		return time.LoadLocationFromTZData(name, data)
	}
	return nil, fmt.Errorf("%s: %w", name, errScheduleZoneUnknown)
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
