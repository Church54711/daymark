package main

import (
	"bytes"
	"crypto/sha256"
	"crypto/tls"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

type hostFixture struct {
	h     *financeHost
	desk  *httptest.Server
	phone *http.Client
}

func testHost(t *testing.T) *hostFixture {
	t.Helper()
	dir := t.TempDir()
	st, err := openLedger(dir)
	if err != nil {
		t.Fatal(err)
	}
	cert, pin, err := hostCertificate(dir)
	if err != nil {
		t.Fatal(err)
	}
	h := &financeHost{store: st, dataDir: dir, ticket: randomToken(), session: randomToken(), fingerprint: pin, assets: http.NotFoundHandler(), ai: http.NotFoundHandler()}
	h.syncService = &deviceListener{store: st, bind: "127.0.0.1", port: 0, cert: cert, handler: h.handler(false)}
	desk := httptest.NewUnstartedServer(h.handler(true))
	h.desktopAddr = desk.Listener.Addr().String()
	desk.Start()
	// Android authenticates the leaf certificate against the pin from Windows.
	pinned := &http.Transport{TLSClientConfig: &tls.Config{InsecureSkipVerify: true, VerifyConnection: func(s tls.ConnectionState) error {
		got := sha256.Sum256(s.PeerCertificates[0].Raw)
		if hex.EncodeToString(got[:]) != pin {
			return errors.New("unexpected sync identity")
		}
		return nil
	}}}
	t.Cleanup(func() { pinned.CloseIdleConnections(); h.syncService.close(); desk.Close() })
	return &hostFixture{h, desk, &http.Client{Transport: pinned, Timeout: 5 * time.Second}}
}

func hostCall(t *testing.T, client *http.Client, method, url, token string, body any, want int) map[string]any {
	t.Helper()
	var r io.Reader
	if body != nil {
		b, err := json.Marshal(body)
		if err != nil {
			t.Fatal(err)
		}
		r = bytes.NewReader(b)
	}
	req, err := http.NewRequest(method, url, r)
	if err != nil {
		t.Fatal(err)
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	res, err := client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	b, err := io.ReadAll(res.Body)
	if err != nil {
		t.Fatal(err)
	}
	if res.StatusCode != want {
		t.Fatalf("%s %s expected %d, received %d: %s", method, req.URL.Path, want, res.StatusCode, b)
	}
	var v map[string]any
	if err = json.Unmarshal(b, &v); err != nil {
		t.Fatal(err)
	}
	return v
}

func TestHostPairSyncConflictsAndRevoke(t *testing.T) {
	f := testHost(t)
	d := func(m, p, token string, b any, status int) map[string]any {
		return hostCall(t, f.desk.Client(), m, f.desk.URL+p, token, b, status)
	}
	desktop := d("POST", "/api/session", "", map[string]any{"ticket": f.h.ticket}, 200)["token"].(string)
	d("GET", "/api/state", "", nil, 401)
	if d("GET", "/api/sync", desktop, nil, 200)["running"] != false {
		t.Fatal("phone sync should be off for a fresh ledger")
	}
	d("GET", "/api/pair", desktop, nil, 409)
	d("POST", "/api/sync/enable", desktop, nil, 200)
	response := d("GET", "/api/pair", desktop, nil, 200)
	phoneURL := response["url"].(string)
	if !strings.HasPrefix(phoneURL, "https://127.0.0.1:") || response["fingerprint"] != f.h.fingerprint {
		t.Fatal("unexpected pairing origin or identity")
	}
	code := response["code"].(string)
	phone := func(m, p, token string, b any, status int) map[string]any {
		return hostCall(t, f.phone, m, phoneURL+p, token, b, status)
	}
	phone("POST", "/api/pair/redeem", "", map[string]any{"code": "incorrect"}, 401)
	pairing := phone("POST", "/api/pair/redeem", "", map[string]any{"code": code, "name": "Tina's phone"}, 200)
	mobile := pairing["token"].(string)
	if pairing["discovery"].(map[string]any)["addresses"].([]any)[0] != "127.0.0.1" {
		t.Fatal("unexpected discovery address")
	}
	phone("GET", "/api/device-info", "", nil, 401)
	info := phone("GET", "/api/device-info", mobile, nil, 200)
	if info["hostId"] != pairing["hostId"] || info["entries"] != nil || info["token"] != nil {
		t.Fatal("lightweight device identity returned unexpected fields")
	}
	if phone("GET", "/api/state", mobile, nil, 200)["discovery"] == nil {
		t.Fatal("paired state lacks updated recovery metadata")
	}
	if pairing["hostId"] != f.h.store.data.HostID {
		t.Fatal("unexpected host identity")
	}
	phone("POST", "/api/pair/redeem", "", map[string]any{"code": code}, 401)
	phone("GET", "/api/agent", mobile, nil, 403)
	phone("GET", "/api/state", desktop, nil, 401)
	d("PUT", "/api/agent", desktop, map[string]string{"scope": "write"}, 200)
	agent := d("GET", "/api/agent", desktop, nil, 200)["token"].(string)
	d("GET", "/api/devices", agent, nil, 403)
	d("GET", "/api/ai/settings", agent, nil, 403)
	entry := ledgerEntry{ID: "tea", Kind: "expense", AmountCents: 600, Label: "Milk tea", Category: "coffee", Date: "2024-02-29"}
	uri := "/api/entries/" + entry.ID
	put := func(base int) map[string]any { return map[string]any{"entry": entry, "baseVersion": base} }
	phone("PUT", uri, mobile, put(0), 200)
	if version := phone("PUT", uri, mobile, put(0), 200)["version"]; version != float64(1) {
		t.Fatal(version)
	}
	read := d("GET", "/api/state", agent, nil, 200)
	if read["discovery"] != nil {
		t.Fatal("agent received device discovery metadata")
	}
	if len(read["entries"].([]any)) != 1 {
		t.Fatal("mobile entry missing from desktop")
	}
	entry.AmountCents = 500
	d("PUT", uri, agent, put(0), 409)
	d("PUT", uri, agent, put(1), 200)
	phone("DELETE", uri, mobile, map[string]any{"baseVersion": 1}, 409)
	d("DELETE", uri, desktop, map[string]any{"baseVersion": 2}, 200)
	d("DELETE", uri, desktop, map[string]any{"baseVersion": 2}, 200)
	conflict := phone("PUT", uri, mobile, put(3), 409)
	if conflict["version"] != float64(3) || conflict["deleted"] != true {
		t.Fatal("tombstone missing", conflict)
	}
	d("POST", "/api/agent/revoke", desktop, nil, 200)
	d("GET", "/api/state", agent, nil, 401)
	devs := d("GET", "/api/devices", desktop, nil, 200)["devices"].([]any)
	dev := devs[0].(map[string]any)
	if _, ok := dev["tokenDigest"]; ok {
		t.Fatal("device digest exposed")
	}
	d("DELETE", "/api/devices/"+dev["id"].(string), desktop, nil, 200)
	phone("GET", "/api/state", mobile, nil, 401)
	d("POST", "/api/sync/disable", desktop, nil, 200)
	if conn, err := net.DialTimeout("tcp", strings.TrimPrefix(phoneURL, "https://"), time.Second); err == nil {
		conn.Close()
		t.Fatal("disabled phone listener was reachable")
	}
	st, err := openLedger(f.h.dataDir)
	if err != nil {
		t.Fatal(err)
	}
	if st.data.HostID != pairing["hostId"] || st.data.Entries["tea"].Version != 3 || len(st.data.Devices) != 0 || st.data.AgentToken != "" {
		t.Fatal("ledger did not persist across reopening")
	}
	_, pin, err := hostCertificate(f.h.dataDir)
	if err != nil || pin != f.h.fingerprint {
		t.Fatal("sync certificate changed")
	}
}

func TestHostPlanAndFailedDiskWrite(t *testing.T) {
	f := testHost(t)
	plan := f.h.store.data.Plan
	plan.AccountType = "roth"
	plan.SavingsStartDate = "2025-04-01"
	plan.StartingCents = -15000
	set := func(v int, p savingsPlan, status int) map[string]any {
		return hostCall(t, f.desk.Client(), "PUT", f.desk.URL+"/api/plan", f.h.session, map[string]any{"plan": p, "baseVersion": v}, status)
	}
	set(0, plan, 200)
	set(0, plan, 200)
	plan.AnnualRate = 6
	set(0, plan, 409)
	invalid := plan
	invalid.SavingsStartDate = "2025-02-29"
	set(1, invalid, 400)
	f.h.store.path = filepath.Join(f.h.dataDir, "missing-dir", "no-file")
	set(1, plan, 500)
	state := hostCall(t, f.desk.Client(), "GET", f.desk.URL+"/api/state", f.h.session, nil, 200)
	if state["planVersion"] != float64(1) || state["plan"].(map[string]any)["annualRate"] != float64(5) {
		t.Fatal("failed writes altered stored data")
	}
}

func TestHostRejectsForeignOriginAndHost(t *testing.T) {
	f := testHost(t)
	for _, k := range []string{"origin", "host"} {
		req, _ := http.NewRequest("GET", f.desk.URL+"/api/state", nil)
		req.Header.Set("Authorization", "Bearer "+f.h.session)
		if k == "origin" {
			req.Header.Set("Origin", "https://other.invalid")
		} else {
			req.Host = "other.invalid"
		}
		res, err := f.desk.Client().Do(req)
		if err != nil {
			t.Fatal(err)
		}
		res.Body.Close()
		if res.StatusCode != 403 {
			t.Fatalf("%s admitted", k)
		}
	}
}

func TestHostConcurrentWriters(t *testing.T) {
	f := testHost(t)
	var wg sync.WaitGroup
	status := make(chan int, 8)
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			body := fmt.Sprintf(`{"baseVersion":0,"entry":{"id":"shared","kind":"expense","amountCents":100,"label":"Test %d","category":"other","date":"2026-12-01"}}`, i)
			req, _ := http.NewRequest("PUT", f.desk.URL+"/api/entries/shared", strings.NewReader(body))
			req.Header.Set("Authorization", "Bearer "+f.h.session)
			req.Header.Set("Content-Type", "application/json")
			res, err := f.desk.Client().Do(req)
			if err != nil {
				status <- 0
				return
			}
			io.Copy(io.Discard, res.Body)
			res.Body.Close()
			status <- res.StatusCode
		}(i)
	}
	wg.Wait()
	close(status)
	accepted := 0
	for s := range status {
		if s == 200 {
			accepted++
		} else if s != 409 {
			t.Fatalf("unexpected status %d", s)
		}
	}
	if accepted != 1 {
		t.Fatalf("%d conflicting writers succeeded", accepted)
	}
}

func TestHostLockAndCorruption(t *testing.T) {
	dir := t.TempDir()
	name := filepath.Join(dir, "test-lock")
	a, err := os.OpenFile(name, os.O_CREATE|os.O_RDWR, 0600)
	if err != nil {
		t.Fatal(err)
	}
	if err = acquireHostLock(a); err != nil {
		a.Close()
		t.Fatal(err)
	}
	b, err := os.OpenFile(name, os.O_RDWR, 0600)
	if err != nil {
		a.Close()
		t.Fatal(err)
	}
	defer b.Close()
	if acquireHostLock(b) == nil {
		a.Close()
		t.Fatal("another process could write the same ledger")
	}
	a.Close()
	if err = acquireHostLock(b); err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(filepath.Join(dir, "ledger.v1"), []byte("invalid ledger"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err = openLedger(dir); err == nil {
		t.Fatal("corrupt ledger was overwritten")
	}
}
