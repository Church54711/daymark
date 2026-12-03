package main

import (
	"maps"
	"net/http"
)

const maxImportBatch = 32

type importReceipt struct {
	ID            string `json:"id"`
	Status        int    `json:"status"`
	Version       int64  `json:"version"`
	Deleted       bool   `json:"deleted"`
	RemovalReview string `json:"removalReview,omitempty"`
	Error         string `json:"error,omitempty"`
	Existing      bool   `json:"existing,omitempty"`
}

// Each entry is a create with baseVersion zero. Independent successes are
// persisted together and returned only after the entire file is committed.
func (h *financeHost) importEntries(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Entries        []ledgerEntry `json:"entries"`
		MutationIDs    []string      `json:"mutationIds,omitempty"`
		RemovalReviews []string      `json:"removalReviews,omitempty"`
	}
	if !readHostJSON(w, r, &in) {
		return
	}
	if len(in.Entries) == 0 || len(in.Entries) > maxImportBatch {
		hostError(w, 400, "Send between 1 and 32 entries per import request.")
		return
	}
	seen := make(map[string]bool, len(in.Entries))
	if len(in.MutationIDs) > 0 && len(in.MutationIDs) != len(in.Entries) {
		hostError(w, 400, "Supply one mutation ID per row.")
		return
	}
	if in.RemovalReviews != nil && len(in.RemovalReviews) != len(in.Entries) {
		hostError(w, 400, "Supply one removal review per row.")
		return
	}
	for _, id := range in.MutationIDs {
		if id != "" && !validRecordID.MatchString(id) {
			hostError(w, 400, "Invalid import mutation ID.")
			return
		}
	}
	for _, e := range in.Entries {
		if seen[e.ID] {
			hostError(w, 400, "Each import request must contain distinct transaction IDs.")
			return
		}
		seen[e.ID] = true
	}
	h.store.mu.Lock()
	defer h.store.mu.Unlock()
	d := h.store.data
	receipts := make([]importReceipt, 0, len(in.Entries))
	changed := false
	var removals removalIndex
	for i := range in.Entries {
		entry := &in.Entries[i]
		mutationID := ""
		if len(in.MutationIDs) > 0 {
			mutationID = in.MutationIDs[i]
		}
		receipt := importReceipt{ID: entry.ID, Status: 200, Version: 1}
		if err := entry.validate(entry.ID); err != nil {
			receipt.Status, receipt.Version, receipt.Error = 400, 0, err.Error()
		} else if rec, exists := d.Entries[entry.ID]; exists {
			entry.Version = rec.Version
			if rec.Version != 1 || rec.Entry == nil || !entry.samePayload(*rec.Entry) {
				receipt.Status, receipt.Version, receipt.Deleted, receipt.Error = 409, rec.Version, rec.Entry == nil, "Another device changed this record. Review the latest version."
			} else {
				receipt.Existing = mutationID != "" && mutationID != rec.MutationID
			}
		} else {
			if entry.isStatementEntry() {
				if removals == nil {
					removals = indexManualRemovals(d.Entries)
				}
				var approval string
				if in.RemovalReviews != nil {
					approval = in.RemovalReviews[i]
				}
				if needed := removals.requiredReview(*entry, approval); needed != "" {
					receipt.Status, receipt.Version, receipt.Error, receipt.RemovalReview = 409, 0, removalReviewReason, needed
					receipts = append(receipts, receipt)
					continue
				}
			}
			if !changed {
				d.Entries = maps.Clone(d.Entries)
				changed = true
			}
			entry.Version = 1
			if entry.StatementMatch == "" {
				entry.StatementMatch = entry.sourceMatch()
			}
			d.Entries[entry.ID] = entryRecord{Entry: entry, Version: 1, MutationID: mutationID}
		}
		receipts = append(receipts, receipt)
	}
	if changed {
		if err := h.store.save(d); err != nil {
			saveFailure(w)
			return
		}
	}
	sendJSON(w, 200, map[string]any{"receipts": receipts})
}
