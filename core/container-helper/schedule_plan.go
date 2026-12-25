package main

import "time"

// scheduleTiming is one job's cadence in the scheduler's zone.
type scheduleTiming struct {
	cron scheduleCron
	zone *time.Location
}

// scheduleClock holds a job's retained due time. It changes only when an
// occurrence comes due: a forward clock jump fires one occurrence, a
// backward jump none until the clock passes the old due time again.
type scheduleClock struct {
	due       time.Time
	scheduled bool
}

func newScheduleClock(timing scheduleTiming, now time.Time) scheduleClock {
	due, scheduled := timing.cron.nextAfter(now, timing.zone)
	return scheduleClock{due: due, scheduled: scheduled}
}

// advance reports whether an occurrence came due at now, and if so retains
// the next one after now.
func (clock *scheduleClock) advance(timing scheduleTiming, now time.Time) bool {
	if !clock.scheduled || clock.due.After(now) {
		return false
	}
	*clock = newScheduleClock(timing, now)
	return true
}

type scheduleOverlap string

const (
	scheduleOverlapSkip  scheduleOverlap = "skip"
	scheduleOverlapAllow scheduleOverlap = "allow"
)

type scheduleOccurrence int

const (
	scheduleOccurrenceFire scheduleOccurrence = iota
	scheduleOccurrenceSkip
)

// scheduleOccurrenceFor decides a due occurrence. A `skip` job is busy while
// a timed run is going or a manual run holds it.
func scheduleOccurrenceFor(overlap scheduleOverlap, busy bool) scheduleOccurrence {
	switch overlap {
	case scheduleOverlapSkip:
		if busy {
			return scheduleOccurrenceSkip
		}
		return scheduleOccurrenceFire
	case scheduleOverlapAllow:
		return scheduleOccurrenceFire
	}
	return scheduleOccurrenceFire
}
