package main

import (
	"encoding/json"
	"os"
	"slices"
	"testing"
	"time"
)

// The occurrence table is shared with plugins/schedule, whose expected values
// Effect's Cron printed. Both sides assert every row.
type scheduleOccurrenceTable struct {
	Parse []struct {
		Name     string `json:"name"`
		Schedule string `json:"schedule"`
		Accepted *struct {
			Seconds  []int `json:"seconds"`
			Minutes  []int `json:"minutes"`
			Hours    []int `json:"hours"`
			Days     []int `json:"days"`
			Months   []int `json:"months"`
			Weekdays []int `json:"weekdays"`
			BothDays bool  `json:"bothDays"`
		} `json:"accepted"`
	} `json:"parse"`
	Next []struct {
		Name     string   `json:"name"`
		Schedule string   `json:"schedule"`
		Policy   string   `json:"policy"`
		Zone     string   `json:"zone"`
		After    string   `json:"after"`
		Instants []string `json:"instants"`
	} `json:"next"`
}

func loadScheduleOccurrenceTable(t *testing.T) scheduleOccurrenceTable {
	t.Helper()
	data, err := os.ReadFile("testdata/schedule-occurrences.json")
	if err != nil {
		t.Fatal(err)
	}
	var table scheduleOccurrenceTable
	if err := json.Unmarshal(data, &table); err != nil {
		t.Fatal(err)
	}
	if len(table.Parse) == 0 || len(table.Next) == 0 {
		t.Fatal("empty occurrence table")
	}
	return table
}

func TestScheduleCronParseMatchesOccurrenceTable(t *testing.T) {
	for _, row := range loadScheduleOccurrenceTable(t).Parse {
		t.Run(row.Name, func(t *testing.T) {
			cron, err := parseScheduleCron(row.Schedule)
			if row.Accepted == nil {
				if err == nil {
					t.Fatalf("%q accepted: %+v", row.Schedule, cron)
				}
				return
			}
			if err != nil {
				t.Fatalf("%q rejected: %v", row.Schedule, err)
			}
			want := row.Accepted
			got := [][]int{cron.seconds, cron.minutes, cron.hours, cron.days, cron.months, cron.weekdays}
			for index, values := range [][]int{want.Seconds, want.Minutes, want.Hours, want.Days, want.Months, want.Weekdays} {
				if !slices.Equal(got[index], values) {
					t.Fatalf("field %d of %q = %v, want %v", index, row.Schedule, got[index], values)
				}
			}
			if cron.bothDays != want.BothDays {
				t.Fatalf("bothDays of %q = %v, want %v", row.Schedule, cron.bothDays, want.BothDays)
			}
		})
	}
}

func TestScheduleCronNextMatchesOccurrenceTable(t *testing.T) {
	for _, row := range loadScheduleOccurrenceTable(t).Next {
		t.Run(row.Name, func(t *testing.T) {
			cron, err := parseScheduleCron(row.Schedule)
			if err != nil {
				t.Fatal(err)
			}
			if string(cron.dstOverlap()) != row.Policy {
				t.Fatalf("policy = %s, want %s", cron.dstOverlap(), row.Policy)
			}
			zone, err := loadScheduleZone(row.Zone)
			if err != nil {
				t.Fatal(err)
			}
			after, err := time.Parse(time.RFC3339, row.After)
			if err != nil {
				t.Fatal(err)
			}
			got := []string{}
			for range max(len(row.Instants), 1) {
				next, ok := cron.nextAfter(after, zone)
				if !ok {
					break
				}
				got = append(got, next.UTC().Format("2006-01-02T15:04:05.000Z"))
				after = next
			}
			if !slices.Equal(got, row.Instants) {
				t.Fatalf("instants = %v, want %v", got, row.Instants)
			}
		})
	}
}
