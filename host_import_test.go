package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net"
	"net/http/httptest"
	"os"
	"os/exec"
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

func TestSameIDRestoreAndConditionalUndo(t *testing.T) {
	h := importTestHost(t)
	e := importTestEntry(101)
	path := "/api/entries/" + e.ID
	restore := "/api/restore/" + e.ID
	put := func(p string, base int, mut string, want int) *httptest.ResponseRecorder {
		return importHandlerCall(t, h, "PUT", p, map[string]any{"entry": e, "baseVersion": base, "mutationId": mut}, want)
	}
	del := func(base int, mut, undoOf string, want int) {
		importHandlerCall(t, h, "DELETE", path, map[string]any{"baseVersion": base, "mutationId": mut, "undoOf": undoOf}, want)
	}
	b := map[string]any{"entries": []ledgerEntry{e}, "mutationIds": []string{"receipt-a"}}
	importHandlerCall(t, h, "POST", "/api/import", b, 200)
	importHandlerCall(t, h, "POST", "/api/import", b, 200)
	b["mutationIds"] = []string{"another-device"}
	existing := importHandlerCall(t, h, "POST", "/api/import", b, 200)
	if !bytes.Contains(existing.Body.Bytes(), []byte(`"existing":true`)) {
		t.Fatal("another device could mistake a duplicate for its own insert")
	}
	del(1, "undo-b", "another-device", 409)
	del(1, "undo-a", "receipt-a", 200)
	del(1, "undo-a", "receipt-a", 200)
	del(1, "unrelated-undo", "receipt-a", 409)
	status := importHandlerCall(t, h, "GET", "/api/state", nil, 200)
	var snapshot struct {
		Tombstones     map[string]int
		UndoTombstones map[string]struct {
			Version    int
			MutationID string
		}
	}
	if err := json.Unmarshal(status.Body.Bytes(), &snapshot); err != nil {
		t.Fatal(err)
	}
	if snapshot.Tombstones[e.ID] != 2 || snapshot.UndoTombstones[e.ID].MutationID != "undo-a" {
		t.Fatal(snapshot)
	}
	// A normal stale PUT can never resurrect a deleted entry at any version.
	put(path, 0, "receipt-a", 409)
	put(path, 2, "fresh-edit", 409)
	put(restore, 1, "stale-restore", 409)
	wrong := map[string]any{"baseVersion": 2, "entry": e, "mutationId": "reimport", "restoreOf": "different-undo"}
	importHandlerCall(t, h, "PUT", restore, wrong, 409)
	wrong["restoreOf"] = "undo-a"
	importHandlerCall(t, h, "PUT", restore, wrong, 200)
	reloaded, err := openLedger(filepath.Dir(h.store.path))
	if err != nil {
		t.Fatal(err)
	}
	h.store = reloaded
	importHandlerCall(t, h, "PUT", restore, wrong, 200)
	if h.store.data.Entries[e.ID].Version != 3 {
		t.Fatal("restore retry changed version")
	}
	del(1, "undo-a", "receipt-a", 409) // old queued undo after restore
	put(restore, 3, "cannot-overwrite-live", 409)
	del(3, "manual", "", 200)
	put(restore, 4, "backup-restore", 200)
	put(restore, 4, "backup-restore", 200)
	if row := h.store.data.Entries[e.ID]; row.Version != 5 || row.Entry.ID != e.ID {
		t.Fatal(row)
	}
}

func TestJSRecoveryWithActualHost(t *testing.T) {
	node, err := exec.LookPath("node")
	if err != nil {
		t.Skip("Node unavailable for browser-client integration test")
	}
	host := importTestHost(t)
	host.ticket = randomToken()
	server := httptest.NewUnstartedServer(host.handler(true))
	host.desktopAddr = server.Listener.Addr().String()
	if !server.Listener.Addr().(*net.TCPAddr).IP.IsLoopback() {
		t.Fatal("integration test must use loopback")
	}
	server.Start()
	defer server.Close()
	command := exec.Command(node, filepath.Join("tests", "integration", "client-recovery.mjs"))
	command.Env = append(os.Environ(), "DAYMARK_TEST_ORIGIN="+server.URL, "DAYMARK_TEST_TICKET="+host.ticket)
	if output, err := command.CombinedOutput(); err != nil {
		t.Fatalf("client recovery: %v\n%s", err, output)
	}
}
