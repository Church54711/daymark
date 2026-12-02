package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http/httptest"
	"path/filepath"
	"testing"
)

func importTestEntry(i int) ledgerEntry {
	return ledgerEntry{ID: fmt.Sprintf("import-%04d", i), Label: fmt.Sprintf("Sample purchase %d", i), AmountCents: int64(350 + i), Kind: "expense", Category: "groceries", Date: "2026-01-09"}
}
func importHandlerCall(t testing.TB, h *financeHost, method, path string, body any, want int) *httptest.ResponseRecorder {
	t.Helper()
	data, err := json.Marshal(body)
	if err != nil {
		t.Fatal(err)
	}
	req := httptest.NewRequest(method, path, bytes.NewReader(data))
	req.Host = h.desktopAddr
	req.Header.Set("Authorization", "Bearer "+h.session)
	req.Header.Set("Content-Type", "application/json")
	w := httptest.NewRecorder()
	h.handler(true).ServeHTTP(w, req)
	if w.Code != want {
		t.Fatalf("got %d want %d: %s", w.Code, want, w.Body)
	}
	return w
}
func importTestHost(t testing.TB) *financeHost {
	t.Helper()
	store, err := openLedger(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	return &financeHost{store: store, session: "test", desktopAddr: "127.0.0.1:47831"}
}
func TestImportGroupReceiptsAndAtomicPersistence(t *testing.T) {
	h := importTestHost(t)
	create := func(entries []ledgerEntry) []importReceipt {
		w := importHandlerCall(t, h, "POST", "/api/import", map[string]any{"entries": entries}, 200)
		var out struct{ Receipts []importReceipt }
		if err := json.Unmarshal(w.Body.Bytes(), &out); err != nil {
			t.Fatal(err)
		}
		return out.Receipts
	}
	one, two, three, four := importTestEntry(1), importTestEntry(2), importTestEntry(3), importTestEntry(4)
	first := create([]ledgerEntry{one, two, three})
	for _, rec := range first {
		if rec.Status != 200 || rec.Version != 1 {
			t.Fatal(first)
		}
	}
	// A dropped success reply must be safely replayable even after restart.
	reopened, err := openLedger(filepath.Dir(h.store.path))
	if err != nil {
		t.Fatal(err)
	}
	h.store = reopened
	importHandlerCall(t, h, "DELETE", "/api/entries/"+two.ID, map[string]int{"baseVersion": 1}, 200)
	edited := three
	edited.Label = "Edited on phone"
	importHandlerCall(t, h, "PUT", "/api/entries/"+three.ID, map[string]any{"baseVersion": 1, "entry": edited}, 200)
	invalid := importTestEntry(5)
	invalid.AmountCents = 0
	mixed := create([]ledgerEntry{one, two, three, four, invalid})
	want := []int{200, 409, 409, 200, 400}
	for i, rec := range mixed {
		if rec.Status != want[i] {
			t.Fatal(mixed)
		}
	}
	if !mixed[1].Deleted || mixed[2].Deleted || mixed[2].Version != 2 || len(h.store.data.Entries) != 4 {
		t.Fatal(mixed)
	}
	importHandlerCall(t, h, "POST", "/api/import", map[string]any{"entries": []ledgerEntry{one, one}}, 400)
	importHandlerCall(t, h, "POST", "/api/import", map[string]any{"entries": make([]ledgerEntry, 33)}, 400)
	h.store.path = filepath.Join(t.TempDir(), "missing-directory", "ledger.v1")
	importHandlerCall(t, h, "POST", "/api/import", map[string]any{"entries": []ledgerEntry{importTestEntry(6), importTestEntry(7)}}, 500)
	if len(h.store.data.Entries) != 4 {
		t.Fatal("failed save published a partial group")
	}
}

func BenchmarkImport512(b *testing.B) {
	for _, size := range []int{1, 32} {
		b.Run(fmt.Sprintf("group-%d", size), func(b *testing.B) {
			entries := make([]ledgerEntry, 512)
			for i := range entries {
				entries[i] = importTestEntry(i)
			}
			b.ResetTimer()
			for i := 0; i < b.N; i++ {
				b.StopTimer()
				h := importTestHost(b)
				b.StartTimer()
				for start := 0; start < len(entries); start += size {
					if size == 1 {
						e := entries[start]
						importHandlerCall(b, h, "PUT", "/api/entries/"+e.ID, map[string]any{"baseVersion": 0, "entry": e}, 200)
					} else {
						importHandlerCall(b, h, "POST", "/api/import", map[string]any{"entries": entries[start : start+size]}, 200)
					}
				}
				if len(h.store.data.Entries) != len(entries) {
					b.Fatal("lost entries")
				}
			}
			b.ReportMetric(float64(len(entries)/size), "writes/op")
		})
	}
}
