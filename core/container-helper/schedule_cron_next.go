package main

import (
	"time"
)

const scheduleSearchBudget = 10_000

// scheduleDstOverlap is Lando's fall-back rule (Effect's onDstOverlap): a
// schedule with unrestricted hours runs in both passes of a repeated hour,
// so interval jobs never pause for an hour; one with restricted hours runs
// once, in the first pass.
type scheduleDstOverlap string

const (
	scheduleDstOverlapBoth    scheduleDstOverlap = "both"
	scheduleDstOverlapEarlier scheduleDstOverlap = "earlier"
)

func (cron scheduleCron) dstOverlap() scheduleDstOverlap {
	if len(cron.hours) == 0 {
		return scheduleDstOverlapBoth
	}
	return scheduleDstOverlapEarlier
}

// nextAfter returns the first occurrence strictly after after, or false when
// the search budget runs out first (the schedule has no next run).
func (cron scheduleCron) nextAfter(after time.Time, zone *time.Location) (time.Time, bool) {
	switch cron.dstOverlap() {
	case scheduleDstOverlapBoth:
		earlier, earlierOK := cron.search(after, zone, scheduleResolveCompatible)
		later, laterOK := cron.search(after, zone, scheduleResolveLater)
		if !earlierOK || !laterOK {
			return time.Time{}, false
		}
		if later.Before(earlier) {
			return later, true
		}
		return earlier, true
	case scheduleDstOverlapEarlier:
		return cron.search(after, zone, scheduleResolveCompatible)
	}
	return time.Time{}, false
}

// scheduleCronSearch ports the forward half of Effect's searchCron. The
// cursor is a wall time held in UTC fields; time.Date normalizes overflowing
// fields exactly as JavaScript's Date setters do.
type scheduleCronSearch struct {
	cron       scheduleCron
	zone       *time.Location
	utc        bool
	input      int64
	resolution scheduleWallResolution
	fold       int64
	foldKnown  bool
}

func (cron scheduleCron) search(after time.Time, zone *time.Location, resolution scheduleWallResolution) (time.Time, bool) {
	s := &scheduleCronSearch{cron: cron, zone: zone, utc: zone.String() == "UTC", input: after.UnixMilli(), resolution: resolution}
	cursor := scheduleWallMillis(zone, s.input)
	if !s.utc {
		if shift := s.input - s.resolve(cursor); shift < 0 {
			cursor += shift
		}
	}
	current := time.UnixMilli(cursor).UTC().Truncate(time.Second).Add(time.Second)
	for step := 0; step < scheduleSearchBudget; step++ {
		next, matched := s.step(current)
		if !matched {
			current = s.adjustGap(next)
			continue
		}
		if s.outOfRange(current.UnixMilli()) {
			current = s.skipOutOfRange(current)
			step = -1
			continue
		}
		return time.UnixMilli(s.resolve(current.UnixMilli())).UTC(), true
	}
	return time.Time{}, false
}

func scheduleWall(year int, month time.Month, day, hour, minute, second int) time.Time {
	return time.Date(year, month, day, hour, minute, second, 0, time.UTC)
}

// step returns the cursor unchanged and true when it matches, or the next
// candidate to try.
func (s *scheduleCronSearch) step(c time.Time) (time.Time, bool) {
	cron, first := s.cron, s.cron.first
	year, month, day := c.Date()
	hour, minute, second := c.Clock()
	if len(cron.seconds) != 0 {
		next := cron.next.second[second]
		if next < 0 {
			return scheduleWall(year, month, day, hour, minute+1, first.second), false
		}
		if next > second {
			return scheduleWall(year, month, day, hour, minute, next), false
		}
	}
	if len(cron.minutes) != 0 {
		next := cron.next.minute[minute]
		if next < 0 {
			return scheduleWall(year, month, day, hour+1, first.minute, first.second), false
		}
		if next > minute {
			return scheduleWall(year, month, day, hour, next, first.second), false
		}
	}
	if len(cron.hours) != 0 {
		next := cron.next.hour[hour]
		if next < 0 {
			return scheduleWall(year, month, day+1, first.hour, first.minute, first.second), false
		}
		if next > hour {
			return scheduleWall(year, month, day, next, first.minute, first.second), false
		}
	}
	if len(cron.weekdays) != 0 || len(cron.days) != 0 {
		if add := s.daysToAdd(c); add != 0 {
			return scheduleWall(year, month, day+add, first.hour, first.minute, first.second), false
		}
	}
	if len(cron.months) != 0 {
		next := cron.next.month[month]
		boundaryDay := 1
		if len(cron.days) != 0 && len(cron.weekdays) == 0 {
			boundaryDay = first.day
		}
		if next < 0 {
			return scheduleWall(year+1, time.Month(first.month), boundaryDay, first.hour, first.minute, first.second), false
		}
		if next > int(month) {
			return scheduleWall(year, time.Month(next), boundaryDay, first.hour, first.minute, first.second), false
		}
	}
	return c, true
}

func (s *scheduleCronSearch) daysToAdd(c time.Time) int {
	cron := s.cron
	weekday, day := int(c.Weekday()), c.Day()
	if cron.bothDays {
		matchesDay := len(cron.days) == 0 || cron.next.day[day] == day
		matchesWeekday := len(cron.weekdays) == 0 || cron.next.weekday[weekday] == weekday
		if matchesDay && matchesWeekday {
			return 0
		}
		return 1
	}
	const unset = 1 << 30
	a, b := unset, unset
	if len(cron.weekdays) != 0 {
		if next := cron.next.weekday[weekday]; next < 0 {
			a = 7 - weekday + cron.first.weekday
		} else {
			a = next - weekday
		}
	}
	if len(cron.days) != 0 && a != 0 {
		inMonth := scheduleWall(c.Year(), c.Month()+1, 0, 0, 0, 0).Day()
		if next := cron.next.day[day]; next < 0 || next > inMonth {
			b = inMonth - day + cron.first.day
		} else {
			b = next - day
		}
	}
	return min(a, b)
}

func (s *scheduleCronSearch) resolve(wall int64) int64 {
	return scheduleInstantMillis(s.zone, wall, s.resolution)
}

// adjustGap moves a candidate forward by the drift its compatible resolution
// shows, as Effect's adjustDst does.
func (s *scheduleCronSearch) adjustGap(c time.Time) time.Time {
	if s.utc {
		return c
	}
	wall := c.UnixMilli()
	adjusted := scheduleWallMillis(s.zone, scheduleInstantMillis(s.zone, wall, scheduleResolveCompatible))
	if drift := wall - adjusted; drift > 0 {
		return c.Add(time.Duration(drift) * time.Millisecond)
	}
	return c
}

// outOfRange reports a candidate that resolves at or before the input, which
// happens only inside a fold, where wall order and instant order differ.
func (s *scheduleCronSearch) outOfRange(wall int64) bool {
	return !s.utc && s.resolve(wall) <= s.input
}

// skipOutOfRange binary-searches the first in-range second when the wall time
// one fold length ahead is in range, else steps one second.
func (s *scheduleCronSearch) skipOutOfRange(c time.Time) time.Time {
	if !s.foldKnown {
		s.fold = (scheduleOffsetMillis(s.zone, s.input-scheduleDayMillis) - scheduleOffsetMillis(s.zone, s.input+scheduleDayMillis)) / 1000
		s.foldKnown = true
	}
	ahead := func(seconds int64) int64 { return c.UnixMilli() + seconds*1000 }
	outside, inside := int64(0), int64(1)
	if s.fold > 0 && !s.outOfRange(ahead(s.fold)) {
		inside = s.fold
		for inside-outside > 1 {
			mid := outside + (inside-outside)/2
			if s.outOfRange(ahead(mid)) {
				outside = mid
			} else {
				inside = mid
			}
		}
	}
	return time.UnixMilli(ahead(inside)).UTC()
}
