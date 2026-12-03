package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"io"
	"net/http/httptest"
	"path/filepath"
	"testing"
	"time"
)

type removalResponse struct {
	Version       int64           `json:"version"`
	Deleted       bool            `json:"deleted"`
	RemovalReview string          `json:"removalReview"`
	Receipts      []importReceipt `json:"receipts"`
}

func reviewRequest(t *testing.T, h *financeHost, method, path string, body any, status int) removalResponse {
	t.Helper()
	reply := importHandlerCall(t, h, method, path, body, status)
	var result removalResponse
	if err := json.Unmarshal(reply.Body.Bytes(), &result); err != nil {
		t.Fatal(err)
	}
	return result
}

func reviewRow(id string) ledgerEntry {
	return ledgerEntry{ID: id, Kind: "expense", Label: "Milk tea", Category: "coffee", Date: "2026-12-01", AmountCents: 650}
}

func putReviewRow(t *testing.T, h *financeHost, row ledgerEntry, base int, approval string, want int) removalResponse {
	t.Helper()
	body := map[string]any{"entry": row, "baseVersion": base}
	if approval != "" {
		body["removalReview"] = approval
	}
	return reviewRequest(t, h, "PUT", "/api/entries/"+row.ID, body, want)
}

func manualRemoval(t *testing.T, h *financeHost, id string) {
	t.Helper()
	putReviewRow(t, h, reviewRow(id), 0, "", 200)
	reviewRequest(t, h, "DELETE", "/api/entries/"+id, map[string]any{"baseVersion": 1}, 200)
}
func reviewHash(reviewed string) string { return fmt.Sprintf("%x", sha256.Sum256([]byte(reviewed))) }

func TestSingleStatementRemovalApprovalTracksTheExactDeletedSet(t *testing.T) {
	h := importTestHost(t)
	manualRemoval(t, h, "original")
	first := reviewHash("original:2")
	candidate := reviewRow("imp-new")
	blocked := putReviewRow(t, h, candidate, 0, "", 409)
	if blocked.Version != 0 || blocked.Deleted || blocked.RemovalReview != first {
		t.Fatal("missing cross-ID conflict details", blocked)
	}
	if _, ok := h.store.data.Entries[candidate.ID]; ok {
		t.Fatal("unapproved create was saved")
	}
	putReviewRow(t, h, candidate, 0, first, 200)
	// This independent manual purchase uses the same values, and is allowed.
	manualRemoval(t, h, "original-2")
	// The full "id:version" strings are sorted. A hyphen sorts before a colon.
	second := reviewHash("original-2:2\noriginal:2")
	another := reviewRow("client-generated")
	another.StatementMatch = another.sourceMatch()
	another.Label = "Renamed in review"
	another.AmountCents = 700
	if got := putReviewRow(t, h, another, 0, first, 409); got.RemovalReview != second {
		t.Fatal("stale review accepted", got)
	}
	// Replaying the original successful create needs no approval, despite the
	// later deletion. The acknowledged entry can also be edited normally.
	if got := putReviewRow(t, h, candidate, 0, "", 200); got.Version != 1 {
		t.Fatal(got)
	}
	candidate.Note = "Updated"
	putReviewRow(t, h, candidate, 1, "", 200)
	putReviewRow(t, h, another, 0, second, 200)
	// An exact backup restoration targets the removed item's own version.
	reviewRequest(t, h, "PUT", "/api/restore/original", map[string]any{"entry": reviewRow("original"), "baseVersion": 2}, 200)
	reviewRequest(t, h, "DELETE", "/api/entries/original", map[string]any{"baseVersion": 3}, 200)
	current := reviewHash("original-2:2\noriginal:4")
	next := reviewRow("plaid-next")
	if got := putReviewRow(t, h, next, 0, second, 409); got.RemovalReview != current {
		t.Fatal("same ID's later deletion should invalidate the approval", got)
	}
	st, err := openLedger(filepath.Dir(h.store.path))
	if err != nil {
		t.Fatal(err)
	}
	h.store = st
	putReviewRow(t, h, next, 0, current, 200)
	d := h.store.data
	if d.Entries["original"].Entry != nil || d.Entries["original-2"].Entry != nil || d.Entries["imp-new"].Version != 2 || d.Entries[another.ID].Entry == nil || d.Entries[next.ID].Entry == nil {
		t.Fatal("approved entries or original deletions changed identity", d.Entries)
	}
}

func TestBatchRemovalReviewsArePerRowAndAtomic(t *testing.T) {
	h := importTestHost(t)
	manualRemoval(t, h, "prior")
	tag := reviewHash("prior:2")
	a := reviewRow("imp-stale")
	b := reviewRow("imp-approved")
	c := reviewRow("imp-unrelated")
	c.AmountCents = 400
	manual := reviewRow("ordinary-uuid")
	rows := []ledgerEntry{a, b, c, manual}
	r := reviewRequest(t, h, "POST", "/api/import", map[string]any{"entries": rows, "removalReviews": []string{"", tag, "", ""}}, 200)
	if len(r.Receipts) != 4 || r.Receipts[0].Status != 409 || r.Receipts[0].RemovalReview != tag || r.Receipts[0].Version != 0 || r.Receipts[0].Error == "" {
		t.Fatal("batch omitted removal receipt", r)
	}
	for _, rec := range r.Receipts[1:] {
		if rec.Status != 200 {
			t.Fatal("independent row was held", rec)
		}
	}
	reviewRequest(t, h, "POST", "/api/import", map[string]any{"entries": rows, "removalReviews": []string{tag}}, 400)
	// Existing accepted rows are idempotent even if another deletion has
	// appeared since their first submission.
	reviewRequest(t, h, "DELETE", "/api/entries/"+manual.ID, map[string]any{"baseVersion": 1}, 200)
	nextToken := reviewHash("ordinary-uuid:2\nprior:2")
	replay := reviewRequest(t, h, "POST", "/api/import", map[string]any{"entries": []ledgerEntry{a, b, c}}, 200).Receipts
	if replay[0].RemovalReview != nextToken || replay[1].Status != 200 || replay[2].Status != 200 {
		t.Fatal(replay)
	}
	different := reviewRow("imp-different")
	different.AmountCents = 210
	h.store.path = filepath.Join(t.TempDir(), "missing", "ledger")
	reviewRequest(t, h, "POST", "/api/import", map[string]any{"entries": []ledgerEntry{a, different}, "removalReviews": []string{nextToken, ""}}, 500)
	if _, ok := h.store.data.Entries[a.ID]; ok {
		t.Fatal("failed disk write published the approved row")
	}
	if _, ok := h.store.data.Entries[different.ID]; ok {
		t.Fatal("failed disk write published an unrelated row")
	}
}

func TestReimportAfterUndoChecksOtherManualRemovals(t *testing.T) {
	h := importTestHost(t)
	e := reviewRow("imp-undo")
	put := func(base int, op, undoOf, review string, want int) removalResponse {
		return reviewRequest(t, h, "PUT", "/api/restore/"+e.ID, map[string]any{"baseVersion": base, "mutationId": op, "restoreOf": undoOf, "entry": e, "removalReview": review}, want)
	}
	reviewRequest(t, h, "PUT", "/api/entries/"+e.ID, map[string]any{"baseVersion": 0, "mutationId": "first", "entry": e}, 200)
	reviewRequest(t, h, "DELETE", "/api/entries/"+e.ID, map[string]any{"baseVersion": 1, "mutationId": "undo1", "undoOf": "first"}, 200)
	put(2, "restore1", "undo1", "", 200)
	reviewRequest(t, h, "DELETE", "/api/entries/"+e.ID, map[string]any{"baseVersion": 3, "mutationId": "undo2", "undoOf": "restore1"}, 200)
	manualRemoval(t, h, "deleted-other")
	want := reviewHash("deleted-other:2")
	r := put(4, "restore2", "undo2", "", 409)
	if r.Version != 4 || !r.Deleted || r.RemovalReview != want {
		t.Fatal("conditional reimport ignored another removal", r)
	}
	put(4, "restore2", "undo2", want, 200)
	put(4, "restore2", "undo2", "", 200)
	if h.store.data.Entries["deleted-other"].Entry != nil || h.store.data.Entries[e.ID].Version != 5 {
		t.Fatal("reimport changed the wrong record")
	}
}

// Pause immediately before JSON EOF, after the caller has prepared and sent
// its row. A deletion that commits in this window must win on both write APIs.
type pauseAtEOF struct {
	*bytes.Reader
	atEOF, resume chan struct{}
}

func (r *pauseAtEOF) Read(p []byte) (int, error) {
	n, err := r.Reader.Read(p)
	if err == io.EOF {
		close(r.atEOF)
		<-r.resume
	}
	return n, err
}
func TestDeletionDuringStaleUploadIsObservedAtWrite(t *testing.T) {
	for _, batch := range []bool{false, true} {
		t.Run(fmt.Sprintf("batch-%t", batch), func(t *testing.T) {
			h := importTestHost(t)
			putReviewRow(t, h, reviewRow("windows-row"), 0, "", 200)
			stale := reviewRow("imp-from-phone")
			method, path := "PUT", "/api/entries/"+stale.ID
			body := map[string]any{"entry": stale, "baseVersion": 0}
			if batch {
				method, path = "POST", "/api/import"
				body = map[string]any{"entries": []ledgerEntry{stale}}
			}
			b, err := json.Marshal(body)
			if err != nil {
				t.Fatal(err)
			}
			paused := &pauseAtEOF{bytes.NewReader(b), make(chan struct{}), make(chan struct{})}
			req := httptest.NewRequest(method, path, paused)
			req.Host = h.desktopAddr
			req.Header.Set("Authorization", "Bearer "+h.session)
			req.Header.Set("Content-Type", "application/json")
			res := httptest.NewRecorder()
			done := make(chan struct{})
			go func() { h.handler(true).ServeHTTP(res, req); close(done) }()
			select {
			case <-paused.atEOF:
			case <-time.After(3 * time.Second):
				close(paused.resume)
				t.Fatal("upload did not reach JSON boundary")
			}
			reviewRequest(t, h, "DELETE", "/api/entries/windows-row", map[string]any{"baseVersion": 1}, 200)
			close(paused.resume)
			<-done
			want := 409
			if batch {
				want = 200
			}
			if res.Code != want || !bytes.Contains(res.Body.Bytes(), []byte(reviewHash("windows-row:2"))) {
				t.Fatalf("stale upload escaped the check: %d %s", res.Code, res.Body)
			}
			if _, ok := h.store.data.Entries[stale.ID]; ok {
				t.Fatal("stale phone upload was persisted")
			}
		})
	}
}
