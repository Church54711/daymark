package main

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestCanonicalStatementDigest(t *testing.T) {
	entry := ledgerEntry{Date: "2026-03-10", Kind: "expense", AmountCents: 725, Label: " \fÉLAN\t\r\n TEA\u00a0BAR\v "}
	const want = "5b97673694dd760fb14530ed2efb7a0e8d37b8e79d17b711e87b59131a22633d"
	if got := entry.sourceMatch(); got != want {
		t.Fatalf("%s, want %s", got, want)
	}
}

func TestStatementMatchSurvivesChangesAndManualDeletion(t *testing.T) {
	h := importTestHost(t)
	entry := ledgerEntry{ID: "imp-source", Date: "2026-03-10", Kind: "expense", AmountCents: 725, Label: "Milk tea on the statement", Category: "coffee", Note: "private purchase note"}
	original := entry.sourceMatch()
	entry.Label = "Edited during review"
	entry.StatementMatch = original
	batch := func(e ledgerEntry) []importReceipt {
		w := importHandlerCall(t, h, "POST", "/api/import", map[string]any{"entries": []ledgerEntry{e}, "mutationIds": []string{"source-op"}}, 200)
		var r struct{ Receipts []importReceipt }
		if err := json.Unmarshal(w.Body.Bytes(), &r); err != nil {
			t.Fatal(err)
		}
		return r.Receipts
	}
	if got := batch(entry); len(got) != 1 || got[0].Status != 200 {
		t.Fatal(got)
	}
	entry.StatementMatch = ""
	if batch(entry)[0].Status != 200 {
		t.Fatal("older client's exact import retry conflicted")
	}
	path := "/api/entries/" + entry.ID
	put := func(endpoint string, base int64, op string, e ledgerEntry, want int) {
		importHandlerCall(t, h, "PUT", endpoint, map[string]any{"baseVersion": base, "entry": e, "mutationId": op}, want)
	}
	entry.Label = "Edited on the phone"
	entry.AmountCents = 800
	put(path, 1, "edit", entry, 200)
	put(path, 1, "edit", entry, 200)
	if got := h.store.data.Entries[entry.ID].Entry.StatementMatch; got != original {
		t.Fatal("an older editing client discarded source data")
	}
	entry.StatementMatch = strings.Repeat("a", 64)
	entry.Date = "2026-03-12"
	put(path, 2, "next-edit", entry, 200)
	put(path, 2, "next-edit", entry, 200)
	if h.store.data.Entries[entry.ID].Entry.StatementMatch != original {
		t.Fatal("later edits replaced the original digest")
	}
	for _, invalid := range []string{"not-a-digest", strings.ToUpper(original), original + "f"} {
		bad := entry
		bad.StatementMatch = invalid
		put(path, 3, "invalid", bad, 400)
	}
	del := map[string]any{"baseVersion": 3, "mutationId": "manual"}
	importHandlerCall(t, h, "DELETE", path, del, 200)
	importHandlerCall(t, h, "DELETE", path, del, 200)
	file, err := os.ReadFile(h.store.path)
	if err != nil {
		t.Fatal(err)
	}
	plain, err := unprotectPrivate(file)
	if err != nil {
		t.Fatal(err)
	}
	for _, s := range []string{entry.Label, entry.Note, entry.Date, "amountCents", entry.Category, "Edited during review"} {
		if bytes.Contains(plain, []byte(s)) {
			t.Fatal("the current tombstone retained deleted row content", s)
		}
	}
	h.store, err = openLedger(filepath.Dir(h.store.path))
	if err != nil {
		t.Fatal(err)
	}
	snapshot := func() map[string]string {
		r := importHandlerCall(t, h, "GET", "/api/state", nil, 200)
		var data struct{ DeletedImportMatches map[string]string }
		if err := json.Unmarshal(r.Body.Bytes(), &data); err != nil || data.DeletedImportMatches == nil {
			t.Fatal("missing digest map", err)
		}
		return data.DeletedImportMatches
	}
	if got := snapshot()[entry.ID]; got != original {
		t.Fatal("new device did not receive previous manual deletion", got)
	}
	restore := "/api/restore/" + entry.ID
	entry.StatementMatch = ""
	put(restore, 4, "restore", entry, 200)
	put(restore, 4, "restore", entry, 200)
	if len(snapshot()) != 0 || h.store.data.Entries[entry.ID].Entry.StatementMatch != original {
		t.Fatal("legacy backup restoration lost source identity or retained a deleted flag")
	}
	importHandlerCall(t, h, "DELETE", path, map[string]any{"baseVersion": 5, "undoOf": "restore", "mutationId": "undo"}, 200)
	if len(snapshot()) != 0 || h.store.data.Entries[entry.ID].DeletedImportMatch != "" {
		t.Fatal("undo incorrectly suppressed a future import")
	}
}

func TestLegacyDeletedAndUnmarkedRows(t *testing.T) {
	h := importTestHost(t)
	manual := importTestEntry(9)
	legacy := manual
	legacy.ID = "imp-historical"
	legacy.Label = "Original statement source"
	d := h.store.data
	for _, row := range []ledgerEntry{manual, legacy} {
		row.Version = 1
		d.Entries[row.ID] = entryRecord{Entry: &row, Version: 1}
	}
	d.Entries["prior-tombstone"] = entryRecord{Version: 2}
	if err := h.store.save(d); err != nil {
		t.Fatal(err)
	}
	st, err := openLedger(filepath.Dir(h.store.path))
	if err != nil {
		t.Fatal(err)
	}
	h.store = st
	edited := legacy
	edited.Label = "Changed after upgrade"
	edited.StatementMatch = strings.Repeat("b", 64)
	importHandlerCall(t, h, "PUT", "/api/entries/"+legacy.ID, map[string]any{"baseVersion": 1, "entry": edited}, 200)
	for _, row := range []ledgerEntry{manual, legacy} {
		v := h.store.data.Entries[row.ID].Version
		importHandlerCall(t, h, "DELETE", "/api/entries/"+row.ID, map[string]any{"baseVersion": v}, 200)
		if match := h.store.data.Entries[row.ID].DeletedImportMatch; match != row.sourceMatch() {
			t.Fatal("incorrect fallback for", row.ID, match)
		}
	}
	if h.store.data.Entries["prior-tombstone"].DeletedImportMatch != "" {
		t.Fatal("an unidentifiable historical deletion acquired a fabricated digest")
	}
}

func TestTrackedPlanReceipts(t *testing.T) {
	h := importTestHost(t)
	change := func(base int, rate int, op string, want int) (int64, bool) {
		body := map[string]any{"baseVersion": base, "plan": map[string]any{"annualRate": rate}}
		if op != "" {
			body["mutationId"] = op
		}
		reply := importHandlerCall(t, h, "PUT", "/api/plan", body, want)
		var result struct {
			Version  int64
			Existing bool
		}
		if err := json.Unmarshal(reply.Body.Bytes(), &result); err != nil {
			t.Fatal(err)
		}
		return result.Version, result.Existing
	}
	version, existing := change(0, 5, "first", 200)
	if version != 1 || existing {
		t.Fatal("initial plan never received a committed version")
	}
	change(1, 6, "tracked-restore", 200)
	st, err := openLedger(filepath.Dir(h.store.path))
	if err != nil {
		t.Fatal(err)
	}
	h.store = st
	for _, tc := range []struct {
		base     int
		op       string
		existing bool
	}{{1, "tracked-restore", false}, {1, "other", true}, {2, "other", true}, {1, "", false}} {
		if version, existing = change(tc.base, 6, tc.op, 200); version != 2 || existing != tc.existing {
			t.Fatal(tc, version, existing)
		}
	}
	change(1, 7, "other", 409)
	change(2, 7, "", 200)
	if _, existing = change(2, 7, "tracked-restore", 200); !existing {
		t.Fatal("a legacy client's write was attributed to the restore")
	}
	change(3, 7, "invalid id", 400)
}
