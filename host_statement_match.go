package main

import (
	"sort"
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

func (e ledgerEntry) isStatementEntry() bool { return e.StatementMatch != "" || importedEntryID(e.ID) }

const removalReviewReason = "A matching transaction was manually deleted. Review the removal before adding this statement row."

// This index only lives for one locked write request. An approval describes
// the exact set of deleted IDs and versions the person actually reviewed.
type removalIndex map[string][]string

func indexManualRemovals(records map[string]entryRecord) removalIndex {
	index := removalIndex{}
	for id, rec := range records {
		if rec.Entry == nil && !rec.UndoDeletion && rec.DeletedImportMatch != "" {
			index[rec.DeletedImportMatch] = append(index[rec.DeletedImportMatch], id+":"+strconv.FormatInt(rec.Version, 10))
		}
	}
	return index
}

func (index removalIndex) requiredReview(e ledgerEntry, approval string) string {
	matches := index[e.sourceMatch()]
	if len(matches) == 0 {
		return ""
	}
	sort.Strings(matches)
	current := tokenDigest(strings.Join(matches, "\n"))
	if approval == current {
		return ""
	}
	return current
}
