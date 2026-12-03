package main

import (
	"strconv"
	"strings"
)

// Use the same deliberately narrow normalization as the statement picker.
// Unicode case and non-ASCII whitespace are part of the merchant label.
func (e ledgerEntry) sourceMatch() string {
	if e.StatementMatch != "" {
		return e.StatementMatch
	}
	words := strings.FieldsFunc(e.Label, func(r rune) bool { return r == ' ' || r >= '\t' && r <= '\r' })
	label := strings.Map(func(r rune) rune {
		if r >= 'A' && r <= 'Z' {
			return r + 'a' - 'A'
		}
		return r
	}, strings.Join(words, " "))
	return tokenDigest(strings.Join([]string{e.Date, e.Kind, strconv.FormatInt(e.AmountCents, 10), label}, "\n"))
}

// Old clients omit source metadata. An otherwise identical replay can still
// match a write made by one of those clients.
func (e ledgerEntry) samePayload(other ledgerEntry) bool {
	if e.StatementMatch == "" || other.StatementMatch == "" {
		e.StatementMatch = ""
		other.StatementMatch = ""
	}
	return e == other
}

func importedEntryID(id string) bool {
	return strings.HasPrefix(id, "imp-") || strings.HasPrefix(id, "plaid-")
}
