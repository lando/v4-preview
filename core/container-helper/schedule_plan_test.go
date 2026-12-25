package main

import (
	"slices"
	"testing"
	"time"
)

func scheduleTestTiming(t *testing.T, schedule, zone string) scheduleTiming {
	t.Helper()
	cron, err := parseScheduleCron(schedule)
	if err != nil {
		t.Fatal(err)
	}
	location, err := loadScheduleZone(zone)
	if err != nil {
		t.Fatal(err)
	}
	return scheduleTiming{cron: cron, zone: location}
}

func scheduleTestInstant(t *testing.T, text string) time.Time {
	t.Helper()
	instant, err := time.Parse(time.RFC3339Nano, text)
	if err != nil {
		t.Fatal(err)
	}
	return instant
}

func TestSchedulePlanFiresOnceAtTheDueTime(t *testing.T) {
	timing := scheduleTestTiming(t, "0 * * * * *", "UTC")
	clock := newScheduleClock(timing, scheduleTestInstant(t, "2026-05-01T12:00:30Z"))
	steps := []struct {
		now   string
		fires bool
		due   string
	}{
		{"2026-05-01T12:00:59.9Z", false, "2026-05-01T12:01:00Z"},
		{"2026-05-01T12:01:00.2Z", true, "2026-05-01T12:02:00Z"},
		{"2026-05-01T12:01:00.9Z", false, "2026-05-01T12:02:00Z"},
	}
	for _, step := range steps {
		if fired := clock.advance(timing, scheduleTestInstant(t, step.now)); fired != step.fires {
			t.Fatalf("at %s fired=%v", step.now, fired)
		}
		if !clock.due.Equal(scheduleTestInstant(t, step.due)) {
			t.Fatalf("at %s due=%s, want %s", step.now, clock.due, step.due)
		}
	}
}

func TestSchedulePlanForwardJumpFiresOneOccurrence(t *testing.T) {
	timing := scheduleTestTiming(t, "0 * * * * *", "UTC")
	clock := newScheduleClock(timing, scheduleTestInstant(t, "2026-05-01T12:00:30Z"))
	jumped := scheduleTestInstant(t, "2026-05-01T15:00:30Z")
	fired := 0
	for range 3 {
		if clock.advance(timing, jumped) {
			fired++
		}
	}
	if fired != 1 || !clock.due.Equal(scheduleTestInstant(t, "2026-05-01T15:01:00Z")) {
		t.Fatalf("fired=%d due=%s", fired, clock.due)
	}
}

func TestSchedulePlanBackwardJumpWaitsForTheRetainedDueTime(t *testing.T) {
	timing := scheduleTestTiming(t, "0 * * * * *", "UTC")
	clock := newScheduleClock(timing, scheduleTestInstant(t, "2026-05-01T12:00:30Z"))
	for _, now := range []string{"2026-05-01T09:00:00Z", "2026-05-01T09:01:00Z", "2026-05-01T12:00:59Z"} {
		if clock.advance(timing, scheduleTestInstant(t, now)) {
			t.Fatalf("fired at %s after the clock went back", now)
		}
	}
	if !clock.advance(timing, scheduleTestInstant(t, "2026-05-01T12:01:00Z")) {
		t.Fatal("did not fire at the retained due time")
	}
}

func TestSchedulePlanJobWithoutNextRunNeverFires(t *testing.T) {
	timing := scheduleTestTiming(t, "0 0 0 31 2 *", "UTC")
	clock := newScheduleClock(timing, scheduleTestInstant(t, "2026-05-01T12:00:00Z"))
	if clock.scheduled || clock.advance(timing, scheduleTestInstant(t, "2099-01-01T00:00:00Z")) {
		t.Fatalf("clock=%+v", clock)
	}
}

func TestSchedulePlanSkipsOnlyABusySkipJob(t *testing.T) {
	for _, tc := range []struct {
		overlap scheduleOverlap
		busy    bool
		want    scheduleOccurrence
	}{
		{scheduleOverlapSkip, true, scheduleOccurrenceSkip},
		{scheduleOverlapSkip, false, scheduleOccurrenceFire},
		{scheduleOverlapAllow, true, scheduleOccurrenceFire},
	} {
		if got := scheduleOccurrenceFor(tc.overlap, tc.busy); got != tc.want {
			t.Fatalf("%s busy=%v: got %v", tc.overlap, tc.busy, got)
		}
	}
}

// A scheduler wakes a little after each due time; the retained due times
// across DST changes must still be the table's instants.
func TestSchedulePlanRetainedDueTimesMatchTheTableAcrossZoneChanges(t *testing.T) {
	for _, row := range loadScheduleOccurrenceTable(t).Next {
		if row.Zone == "UTC" || len(row.Instants) == 0 {
			continue
		}
		t.Run(row.Name, func(t *testing.T) {
			timing := scheduleTestTiming(t, row.Schedule, row.Zone)
			clock := newScheduleClock(timing, scheduleTestInstant(t, row.After))
			got := []string{}
			for len(got) < len(row.Instants) && clock.scheduled {
				got = append(got, clock.due.UTC().Format("2006-01-02T15:04:05.000Z"))
				if !clock.advance(timing, clock.due.Add(700*time.Millisecond)) {
					t.Fatal("due occurrence did not fire")
				}
			}
			if !slices.Equal(got, row.Instants) {
				t.Fatalf("due times = %v, want %v", got, row.Instants)
			}
		})
	}
}
