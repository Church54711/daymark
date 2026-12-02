package main

import (
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"net"
	"net/http"
	"os"
	"sort"
	"strings"
	"sync"
	"time"
	"unicode/utf8"
)

type financeHost struct {
	syncService *deviceListener
	quit        func()
	store       *ledgerStore
	dataDir     string
	desktopAddr string
	syncPort    int
	fingerprint string
	ticket      string
	session     string
	assets      http.Handler
	ai          http.Handler
	pairMu      sync.Mutex
	pairCode    string
	pairUntil   time.Time
	pairTries   int
}

func sendJSON(w http.ResponseWriter, status int, data any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(data)
}

func hostError(w http.ResponseWriter, status int, msg string) {
	sendJSON(w, status, map[string]string{"error": msg})
}

func readHostJSON(w http.ResponseWriter, r *http.Request, target any) bool {
	if !strings.EqualFold(strings.TrimSpace(strings.Split(r.Header.Get("Content-Type"), ";")[0]), "application/json") {
		hostError(w, 415, "Send a JSON request with Content-Type application/json.")
		return false
	}
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 64<<10))
	dec.DisallowUnknownFields()
	err := dec.Decode(target)
	if err == nil && dec.Decode(new(any)) != io.EOF {
		err = errors.New("extra JSON")
	}
	if err != nil {
		hostError(w, 400, "The request contains invalid fields or JSON.")
		return false
	}
	return true
}

func (h *financeHost) handler(desktop bool) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Referrer-Policy", "no-referrer")
		w.Header().Set("X-Frame-Options", "DENY")
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("Content-Security-Policy", "default-src 'self'; script-src 'self'; worker-src 'self' blob:; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self'; connect-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'")
		origin := r.Header.Get("Origin")
		if desktop {
			if r.Host != h.desktopAddr || (origin != "" && origin != "http://"+h.desktopAddr) || r.Header.Get("Sec-Fetch-Site") == "cross-site" {
				hostError(w, 403, "This request must originate in your desktop app.")
				return
			}
		} else if r.TLS == nil || !localTLSHost(r) || (origin != "" && origin != "https://appassets.androidplatform.net") {
			hostError(w, 403, "Use the paired HTTPS address.")
			return
		}
		path := r.URL.Path
		if !strings.HasPrefix(path, "/api/") {
			if desktop && (r.Method == "GET" || r.Method == "HEAD") {
				h.assets.ServeHTTP(w, r)
				return
			}
			http.NotFound(w, r)
			return
		}
		if desktop && path == "/api/session" && r.Method == "POST" {
			var in struct {
				Ticket string `json:"ticket"`
			}
			if !readHostJSON(w, r, &in) {
				return
			}
			if !tokenEqual(in.Ticket, h.ticket) {
				hostError(w, 401, "Open the app from its Windows launcher.")
				return
			}
			h.store.mu.Lock()
			id := h.store.data.HostID
			h.store.mu.Unlock()
			sendJSON(w, 200, map[string]string{"token": h.session, "hostId": id})
			return
		}
		if !desktop && path == "/api/pair/redeem" && r.Method == "POST" {
			h.redeem(w, r)
			return
		}
		bearer, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
		if !ok {
			bearer = ""
		}
		role := h.role(bearer, desktop)
		if role == "" {
			hostError(w, 401, "Reconnect your device or reopen the Windows app.")
			return
		}
		switch {
		case path == "/api/state" && r.Method == "GET":
			h.state(w)
		case path == "/api/import" && r.Method == "POST":
			h.importEntries(w, r)
		case strings.HasPrefix(path, "/api/entries/") && (r.Method == "PUT" || r.Method == "DELETE"):
			h.changeEntry(w, r, strings.TrimPrefix(path, "/api/entries/"))
		case path == "/api/plan" && r.Method == "PUT":
			h.changePlan(w, r)
		case role != "desktop":
			hostError(w, 403, "This operation requires the Windows app.")
		case path == "/api/pair" && r.Method == "GET":
			h.pair(w)
		case path == "/api/sync" && r.Method == "GET":
			sendJSON(w, 200, h.syncService.status())
		case (path == "/api/sync/enable" || path == "/api/sync/disable") && r.Method == "POST":
			enabled := path == "/api/sync/enable"
			if err := h.syncService.set(enabled); err != nil {
				hostError(w, 503, err.Error())
				return
			}
			if !enabled {
				h.pairMu.Lock()
				h.pairCode = ""
				h.pairMu.Unlock()
			}
			sendJSON(w, 200, map[string]bool{"ok": true})
		case path == "/api/devices" && r.Method == "GET":
			h.devices(w)
		case strings.HasPrefix(path, "/api/devices/") && r.Method == "DELETE":
			h.removeDevice(w, strings.TrimPrefix(path, "/api/devices/"))
		case path == "/api/agent" && r.Method == "GET":
			h.agent(w, true)
		case path == "/api/agent/revoke" && r.Method == "POST":
			h.agent(w, false)
		case path == "/api/host/quit" && r.Method == "POST":
			sendJSON(w, 200, map[string]bool{"ok": true})
			if h.quit != nil {
				h.quit()
			}
		case strings.HasPrefix(path, "/api/ai/") || strings.HasPrefix(path, "/api/plaid/"):
			h.ai.ServeHTTP(w, r)
		default:
			hostError(w, 404, "Unknown endpoint or method.")
		}
	})
}

func (h *financeHost) role(token string, desktop bool) string {
	if token == "" || len(token) > 200 {
		return ""
	}
	if desktop && tokenEqual(token, h.session) {
		return "desktop"
	}
	h.store.mu.Lock()
	defer h.store.mu.Unlock()
	if desktop {
		if tokenEqual(token, h.store.data.AgentToken) {
			return "agent"
		}
		return ""
	}
	digest := tokenDigest(token)
	for _, dev := range h.store.data.Devices {
		if tokenEqual(digest, dev.TokenDigest) {
			return "device"
		}
	}
	return ""
}

func (h *financeHost) state(w http.ResponseWriter) {
	h.store.mu.Lock()
	d := h.store.data
	h.store.mu.Unlock()
	entries := make([]ledgerEntry, 0, len(d.Entries))
	for _, rec := range d.Entries {
		if rec.Entry != nil {
			entries = append(entries, *rec.Entry)
		}
	}
	sort.Slice(entries, func(i, j int) bool {
		if entries[i].Date == entries[j].Date {
			return entries[i].ID < entries[j].ID
		}
		return entries[i].Date > entries[j].Date
	})
	sendJSON(w, 200, map[string]any{"hostId": d.HostID, "entries": entries, "plan": d.Plan, "planVersion": d.PlanVersion})
}

func versionResponse(w http.ResponseWriter, v int64) {
	sendJSON(w, 200, map[string]int64{"version": v})
}
func versionConflict(w http.ResponseWriter, v int64, deleted bool) {
	sendJSON(w, 409, map[string]any{"error": "Another device changed this record. Review the latest version.", "version": v, "deleted": deleted})
}
func saveFailure(w http.ResponseWriter) {
	hostError(w, 500, "Windows could not save the change. Check free space and access to the app data folder, then retry.")
}

func (h *financeHost) changeEntry(w http.ResponseWriter, r *http.Request, id string) {
	if !validRecordID.MatchString(id) {
		hostError(w, 400, "Invalid entry ID.")
		return
	}
	var in struct {
		Entry *ledgerEntry `json:"entry"`
		Base  *int64       `json:"baseVersion"`
	}
	if !readHostJSON(w, r, &in) {
		return
	}
	if in.Base == nil || *in.Base < 0 {
		hostError(w, 400, "Supply a nonnegative baseVersion.")
		return
	}
	if r.Method == "PUT" {
		if in.Entry == nil {
			hostError(w, 400, "Supply the entry to save.")
			return
		}
		if err := in.Entry.validate(id); err != nil {
			hostError(w, 400, err.Error())
			return
		}
	} else {
		in.Entry = nil
	}
	h.store.mu.Lock()
	defer h.store.mu.Unlock()
	d := h.store.data
	rec, exists := d.Entries[id]
	if in.Entry != nil {
		in.Entry.Version = rec.Version
	}
	retry := exists && *in.Base == rec.Version-1 && ((in.Entry == nil && rec.Entry == nil) || (in.Entry != nil && rec.Entry != nil && *in.Entry == *rec.Entry))
	if retry {
		versionResponse(w, rec.Version)
		return
	}
	if *in.Base != rec.Version || (exists && rec.Entry == nil) {
		versionConflict(w, rec.Version, exists && rec.Entry == nil)
		return
	}
	if !exists && in.Entry == nil {
		hostError(w, 404, "Entry not found.")
		return
	}
	v := rec.Version + 1
	if in.Entry != nil {
		in.Entry.Version = v
	}
	d.Entries = maps.Clone(d.Entries)
	d.Entries[id] = entryRecord{Entry: in.Entry, Version: v}
	if err := h.store.save(d); err != nil {
		saveFailure(w)
		return
	}
	versionResponse(w, v)
}

func (h *financeHost) changePlan(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Plan *savingsPlan `json:"plan"`
		Base *int64       `json:"baseVersion"`
	}
	if !readHostJSON(w, r, &in) {
		return
	}
	if in.Base == nil || *in.Base < 0 || in.Plan == nil {
		hostError(w, 400, "Supply the plan and its nonnegative baseVersion.")
		return
	}
	if err := in.Plan.validate(); err != nil {
		hostError(w, 400, err.Error())
		return
	}
	h.store.mu.Lock()
	defer h.store.mu.Unlock()
	d := h.store.data
	if d.PlanVersion > 0 && *in.Base == d.PlanVersion-1 && *in.Plan == d.Plan {
		versionResponse(w, d.PlanVersion)
		return
	}
	if *in.Base != d.PlanVersion {
		versionConflict(w, d.PlanVersion, false)
		return
	}
	d.Plan = *in.Plan
	d.PlanVersion++
	if err := h.store.save(d); err != nil {
		saveFailure(w)
		return
	}
	versionResponse(w, d.PlanVersion)
}

func localTLSHost(r *http.Request) bool {
	local, ok := r.Context().Value(http.LocalAddrContextKey).(*net.TCPAddr)
	if !ok {
		return false
	}
	host, port, err := net.SplitHostPort(r.Host)
	peer, _, peerErr := net.SplitHostPort(r.RemoteAddr)
	return err == nil && peerErr == nil && port == fmt.Sprint(local.Port) && local.IP.Equal(net.ParseIP(host)) && currentSyncPeer(local.IP, net.ParseIP(peer))
}

func (h *financeHost) pair(w http.ResponseWriter) {
	urls, _ := h.syncService.addresses()
	if len(urls) == 0 {
		hostError(w, 409, "Enable phone sync on this PC first.")
		return
	}
	const alphabet = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ"
	var raw [8]byte
	if _, err := rand.Read(raw[:]); err != nil {
		hostError(w, 500, "Could not issue a pairing code.")
		return
	}
	for i, b := range raw {
		raw[i] = alphabet[int(b)%len(alphabet)]
	}
	code := string(raw[:])
	until := time.Now().UTC().Add(10 * time.Minute)
	h.pairMu.Lock()
	h.pairCode, h.pairUntil, h.pairTries = code, until, 0
	h.pairMu.Unlock()
	sendJSON(w, 200, map[string]any{"url": urls[0], "urls": urls, "fingerprint": h.fingerprint, "code": code, "expiresAt": until})
}

func (h *financeHost) redeem(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Code string `json:"code"`
		Name string `json:"name"`
	}
	if !readHostJSON(w, r, &in) {
		return
	}
	in.Name = strings.TrimSpace(in.Name)
	if utf8.RuneCountInString(in.Name) > 100 {
		hostError(w, 400, "Device names must be at most 100 characters.")
		return
	}
	if in.Name == "" {
		in.Name = "Android device"
	}
	h.pairMu.Lock()
	defer h.pairMu.Unlock()
	if !time.Now().Before(h.pairUntil) || h.pairTries >= 16 || h.pairCode == "" {
		hostError(w, 401, "Generate a new pairing code on Windows.")
		return
	}
	if !tokenEqual(strings.ToUpper(strings.TrimSpace(in.Code)), h.pairCode) {
		h.pairTries++
		hostError(w, 401, "Check the pairing code shown on Windows.")
		return
	}
	h.store.mu.Lock()
	defer h.store.mu.Unlock()
	d := h.store.data
	token := randomToken()
	dev := pairedDevice{ID: randomToken(), Name: in.Name, PairedAt: time.Now().UTC(), TokenDigest: tokenDigest(token)}
	d.Devices = maps.Clone(d.Devices)
	d.Devices[dev.ID] = dev
	if err := h.store.save(d); err != nil {
		saveFailure(w)
		return
	}
	h.pairCode = ""
	sendJSON(w, 200, map[string]string{"token": token, "hostId": d.HostID})
}

func (h *financeHost) devices(w http.ResponseWriter) {
	h.store.mu.Lock()
	d := h.store.data
	h.store.mu.Unlock()
	type visibleDevice struct {
		ID       string    `json:"id"`
		Name     string    `json:"name"`
		PairedAt time.Time `json:"pairedAt"`
	}
	devices := make([]visibleDevice, 0, len(d.Devices))
	for _, v := range d.Devices {
		devices = append(devices, visibleDevice{v.ID, v.Name, v.PairedAt})
	}
	sort.Slice(devices, func(i, j int) bool { return devices[i].PairedAt.Before(devices[j].PairedAt) })
	sendJSON(w, 200, map[string]any{"devices": devices})
}

func (h *financeHost) removeDevice(w http.ResponseWriter, id string) {
	h.store.mu.Lock()
	defer h.store.mu.Unlock()
	d := h.store.data
	if _, ok := d.Devices[id]; !ok {
		hostError(w, 404, "The device is already disconnected.")
		return
	}
	d.Devices = maps.Clone(d.Devices)
	delete(d.Devices, id)
	if err := h.store.save(d); err != nil {
		saveFailure(w)
		return
	}
	sendJSON(w, 200, map[string]bool{"ok": true})
}

func (h *financeHost) agent(w http.ResponseWriter, grant bool) {
	h.store.mu.Lock()
	defer h.store.mu.Unlock()
	d := h.store.data
	if !grant || d.AgentToken == "" {
		d.AgentToken = ""
		if grant {
			d.AgentToken = randomToken()
		}
		if err := h.store.save(d); err != nil {
			saveFailure(w)
			return
		}
	}
	if !grant {
		sendJSON(w, 200, map[string]bool{"ok": true})
		return
	}
	exe, _ := os.Executable()
	sendJSON(w, 200, map[string]string{"url": "http://" + h.desktopAddr, "token": d.AgentToken, "executable": exe, "profile": h.dataDir})
}
