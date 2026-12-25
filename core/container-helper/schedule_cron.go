package main

import (
	"errors"
	"fmt"
	"slices"
	"strconv"
	"strings"
)

// scheduleCron is a port of Effect's Cron parse (effect/src/Cron.ts), quirks
// included, so the scheduler and the host's `schedule:list` projection agree
// on every occurrence. testdata/schedule-occurrences.json holds the values
// Effect printed; both sides assert them.
type scheduleCron struct {
	seconds, minutes, hours, days, months, weekdays []int
	// bothDays is Effect's `and`: both day fields must match.
	bothDays bool
	next     scheduleCronTables
	first    scheduleCronBoundary
}

// scheduleCronTables map a field value to the smallest allowed value at or
// above it, or -1 when none is left in the field.
type scheduleCronTables struct {
	second, minute [60]int
	hour           [24]int
	day            [32]int
	month          [13]int
	weekday        [7]int
}

type scheduleCronBoundary struct {
	second, minute, hour, day, month, weekday int
}

type scheduleCronField struct {
	min, max  int
	aliases   map[string]int
	normalize func(int) int
}

var (
	errScheduleCronFieldCount = errors.New("expected 5 or 6 fields")
	scheduleSecondField       = scheduleCronField{min: 0, max: 59}
	scheduleMinuteField       = scheduleCronField{min: 0, max: 59}
	scheduleHourField         = scheduleCronField{min: 0, max: 23}
	scheduleDayField          = scheduleCronField{min: 1, max: 31}
	scheduleMonthField        = scheduleCronField{min: 1, max: 12, aliases: map[string]int{
		"jan": 1, "feb": 2, "mar": 3, "apr": 4, "may": 5, "jun": 6,
		"jul": 7, "aug": 8, "sep": 9, "oct": 10, "nov": 11, "dec": 12,
	}}
	scheduleWeekdayField = scheduleCronField{min: 0, max: 7, aliases: map[string]int{
		"sun": 0, "mon": 1, "tue": 2, "wed": 3, "thu": 4, "fri": 5, "sat": 6,
	}, normalize: func(value int) int {
		if value == 7 {
			return 0
		}
		return value
	}}
)

// scheduleCronFieldError names the field text Effect would reject.
type scheduleCronFieldError struct {
	field, reason string
}

func (e *scheduleCronFieldError) Error() string {
	return fmt.Sprintf("field %q: %s", e.field, e.reason)
}

func parseScheduleCron(text string) (scheduleCron, error) {
	segments := strings.Fields(text)
	if len(segments) == 5 {
		segments = append([]string{"0"}, segments...)
	}
	if len(segments) != 6 {
		return scheduleCron{}, errScheduleCronFieldCount
	}
	fields := []scheduleCronField{scheduleSecondField, scheduleMinuteField, scheduleHourField,
		scheduleDayField, scheduleMonthField, scheduleWeekdayField}
	values := make([][]int, 6)
	wildcards := make([]bool, 6)
	for index, field := range fields {
		parsed, wildcard, err := field.parse(segments[index])
		if err != nil {
			return scheduleCron{}, err
		}
		values[index], wildcards[index] = parsed, wildcard
	}
	cron := scheduleCron{
		seconds: values[0], minutes: values[1], hours: values[2],
		days: values[3], months: values[4], weekdays: values[5],
		bothDays: (wildcards[3] || wildcards[5]) && len(values[3]) != 0 && len(values[5]) != 0,
	}
	scheduleFillNext(cron.next.second[:], cron.seconds)
	scheduleFillNext(cron.next.minute[:], cron.minutes)
	scheduleFillNext(cron.next.hour[:], cron.hours)
	scheduleFillNext(cron.next.day[:], cron.days)
	scheduleFillNext(cron.next.month[:], cron.months)
	scheduleFillNext(cron.next.weekday[:], cron.weekdays)
	cron.first = scheduleCronBoundary{
		second: scheduleFirstOr(cron.seconds, 0), minute: scheduleFirstOr(cron.minutes, 0),
		hour: scheduleFirstOr(cron.hours, 0), day: scheduleFirstOr(cron.days, 1),
		month: scheduleFirstOr(cron.months, 1), weekday: scheduleFirstOr(cron.weekdays, 0),
	}
	return cron, nil
}

// parse ports Effect's parseSegment. A field whose first list item is `*` or
// `*/1` is unrestricted (an empty set) whatever the rest of the list says.
func (field scheduleCronField) parse(text string) ([]int, bool, error) {
	items := strings.Split(text, ",")
	firstRaw, firstStep, err := field.splitStep(text, items[0])
	if err != nil {
		return nil, false, err
	}
	wildcard := firstRaw == "*"
	unrestricted := wildcard && firstStep == 1
	set := map[int]bool{}
	add := func(value int) {
		if unrestricted {
			return
		}
		if field.normalize != nil {
			value = field.normalize(value)
		}
		set[value] = true
	}
	for index, item := range items {
		raw, step := firstRaw, firstStep
		if index > 0 {
			if raw, step, err = field.splitStep(text, item); err != nil {
				return nil, false, err
			}
		}
		if raw == "*" {
			if index == 0 && step == 1 {
				continue
			}
			for value := field.min; value <= field.max; value += step {
				add(value)
			}
			continue
		}
		leftText, rightText, isRange := strings.Cut(raw, "-")
		left, err := field.value(text, leftText)
		if err != nil {
			return nil, false, err
		}
		right := left
		if !isRange && step > 0 && strings.Contains(item, "/") {
			right = field.max
		}
		if isRange {
			if right, err = field.value(text, rightText); err != nil {
				return nil, false, err
			}
			if left > right {
				return nil, false, &scheduleCronFieldError{text, "invalid value range"}
			}
		}
		for value := left; value <= right; value += step {
			add(value)
		}
	}
	values := make([]int, 0, len(set))
	for value := range set {
		values = append(values, value)
	}
	slices.Sort(values)
	return values, wildcard, nil
}

// splitStep returns the item without its step and the step, 1 when absent.
func (field scheduleCronField) splitStep(text, item string) (string, int, error) {
	raw, stepText, stepped := strings.Cut(item, "/")
	if !stepped {
		return raw, 1, nil
	}
	if !scheduleDecimal(stepText) {
		return "", 0, &scheduleCronFieldError{text, "expected step value to be a positive integer"}
	}
	step, err := strconv.Atoi(stepText)
	if err != nil || step > field.max {
		return "", 0, &scheduleCronFieldError{text, fmt.Sprintf("expected step value to be less than or equal to %d", field.max)}
	}
	if step < 1 {
		return "", 0, &scheduleCronFieldError{text, "expected step value to be greater than 0"}
	}
	return raw, step, nil
}

func (field scheduleCronField) value(text, raw string) (int, error) {
	if value, ok := field.aliases[strings.ToLower(raw)]; ok {
		return value, nil
	}
	if !scheduleDecimal(raw) {
		return 0, &scheduleCronFieldError{text, "expected a positive integer"}
	}
	value, err := strconv.Atoi(raw)
	if err != nil || value < field.min || value > field.max {
		return 0, &scheduleCronFieldError{text, fmt.Sprintf("expected a value between %d and %d", field.min, field.max)}
	}
	return value, nil
}

func scheduleDecimal(text string) bool {
	if text == "" {
		return false
	}
	for index := 0; index < len(text); index++ {
		if text[index] < '0' || text[index] > '9' {
			return false
		}
	}
	return true
}

func scheduleFillNext(table []int, values []int) {
	index := len(values) - 1
	current := -1
	for slot := len(table) - 1; slot >= 0; slot-- {
		for index >= 0 && values[index] >= slot {
			current = values[index]
			index--
		}
		table[slot] = current
	}
}

func scheduleFirstOr(values []int, fallback int) int {
	if len(values) == 0 {
		return fallback
	}
	return values[0]
}
