package main

import (
	"regexp"
	"strings"
	"time"
	"unicode/utf8"
)

// A template is a reminder. Recording an occurrence requires an explicit
// action and creates an ordinary ledger entry shared by both devices.
type recurringTemplate struct {
	ID          string `json:"id"`
	Kind        string `json:"kind"`
	Label       string `json:"label"`
	Category    string `json:"category"`
	AmountCents int64  `json:"amountCents"`
	Day         int    `json:"day"`
	StartMonth  string `json:"startMonth"`
}

var regularID = regexp.MustCompile(`^[A-Za-z0-9_-]{1,64}$`)

func validRecurringTemplates(rules []recurringTemplate) bool {
	if len(rules) > 100 {
		return false
	}
	ids := make(map[string]bool, len(rules))
	for _, rule := range rules {
		if ids[rule.ID] || !regularID.MatchString(rule.ID) {
			return false
		}
		ids[rule.ID] = true
		month, err := time.Parse("2006-01", rule.StartMonth)
		if err != nil || month.Year() < 1000 || rule.Day < 1 || rule.Day > 31 {
			return false
		}
		if rule.Kind != "income" && rule.Kind != "expense" {
			return false
		}
		if strings.TrimSpace(rule.Label) == "" || utf8.RuneCountInString(rule.Label) > 180 || strings.TrimSpace(rule.Category) == "" || utf8.RuneCountInString(rule.Category) > 80 {
			return false
		}
		if rule.AmountCents < 1 || rule.AmountCents > maxMoney {
			return false
		}
	}
	return true
}
