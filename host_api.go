package main

import (
	"bytes"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"net"
	"net/http"
	"reflect"
	"sort"
	"strings"
	"sync"
	"time"
	"unicode/utf8"
)

type financeHost struct {
	updates     hostUpdater
	agentMu     sync.RWMutex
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
	limit := int64(64 << 10)
	if r.URL.Path == "/api/plan" {
		limit = 512 << 10
	}
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, limit))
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
		if desktop && path == "/api/agent/proof" && r.Method == "GET" {
			h.agentProof(w, r)
			return
		}
		bearer, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
		if !ok {
			bearer = ""
		}
		role := h.role(bearer, desktop)
		if (role == "agent-read" || role == "agent-write") && r.Method != "GET" {
			// A downgrade or revocation waits for previously authorized
			// operations to finish, then applies to every subsequent request.
			h.agentMu.RLock()
			defer h.agentMu.RUnlock()
			role = h.role(bearer, desktop)
		}
		if role == "" {
			hostError(w, 401, "Reconnect your device or reopen the Windows app.")
			return
		}
		switch {
		case path == "/api/state" && r.Method == "GET":
			h.state(w, role == "device")
		case role == "agent-read":
			hostError(w, 403, "This agent has analysis-only access. Change its permissions to Read and edit in Daymark’s Connections to modify the ledger.")
		case path == "/api/device-info" && role == "device" && r.Method == "GET":
			h.store.mu.Lock()
			id := h.store.data.HostID
			h.store.mu.Unlock()
			sendJSON(w, 200, map[string]any{"hostId": id, "discovery": h.syncService.discovery()})
		case path == "/api/import" && r.Method == "POST":
			h.importEntries(w, r)
		case strings.HasPrefix(path, "/api/entries/") && (r.Method == "PUT" || r.Method == "DELETE"):
			h.changeEntry(w, r, strings.TrimPrefix(path, "/api/entries/"), false)
		case strings.HasPrefix(path, "/api/restore/") && r.Method == "PUT":
			h.changeEntry(w, r, strings.TrimPrefix(path, "/api/restore/"), true)
		case path == "/api/plan" && r.Method == "PUT":
			h.changePlan(w, r)
		case role != "desktop":
			hostError(w, 403, "This operation requires the Windows app.")
		case path == "/api/updates" && r.Method == "GET",
			path == "/api/updates/check" && r.Method == "POST",
			path == "/api/updates/install" && r.Method == "POST":
			h.handleUpdates(w, r)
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
		case path == "/api/agent" && (r.Method == "GET" || r.Method == "PUT"), path == "/api/agent/status" && r.Method == "GET":
			h.manageAgent(w, r)
		case path == "/api/agent/revoke" && r.Method == "POST":
			h.manageAgent(w, r)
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
			return "agent-" + agentAccess(h.store.data)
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

func (h *financeHost) state(w http.ResponseWriter, device bool) {
	h.store.mu.Lock()
	d := h.store.data
	h.store.mu.Unlock()
	entries := make([]ledgerEntry, 0, len(d.Entries))
	tombstones := map[string]int64{}
	undoTombstones := map[string]any{}
	deletedImportMatches := map[string]string{}
	for id, rec := range d.Entries {
		if rec.Entry != nil {
			entries = append(entries, *rec.Entry)
		} else {
			tombstones[id] = rec.Version
			if rec.UndoDeletion {
				undoTombstones[id] = map[string]any{"version": rec.Version, "mutationId": rec.MutationID}
			} else if rec.DeletedImportMatch != "" {
				deletedImportMatches[id] = rec.DeletedImportMatch
			}
		}
	}
	sort.Slice(entries, func(i, j int) bool {
		if entries[i].Date == entries[j].Date {
			return entries[i].ID < entries[j].ID
		}
		return entries[i].Date > entries[j].Date
	})
	result := map[string]any{"hostId": d.HostID, "entries": entries, "plan": d.Plan, "planVersion": d.PlanVersion, "tombstones": tombstones, "supportsRecovery": true}
	result["undoTombstones"] = undoTombstones
	result["deletedImportMatches"] = deletedImportMatches
	result["supportsRemovalReview"] = true
	result["supportsPlanMutationIds"] = true
	if device {
		result["discovery"] = h.syncService.discovery()
	}
	sendJSON(w, 200, result)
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

func (h *financeHost) changeEntry(w http.ResponseWriter, r *http.Request, id string, restore bool) {
	if !validRecordID.MatchString(id) {
		hostError(w, 400, "Invalid entry ID.")
		return
	}
	var in struct {
		Entry         *ledgerEntry `json:"entry"`
		Base          *int64       `json:"baseVersion"`
		MutationID    string       `json:"mutationId,omitempty"`
		UndoOf        string       `json:"undoOf,omitempty"`
		RestoreOf     string       `json:"restoreOf,omitempty"`
		RemovalReview string       `json:"removalReview,omitempty"`
	}
	if !readHostJSON(w, r, &in) {
		return
	}
	if in.Base == nil || *in.Base < 0 {
		hostError(w, 400, "Supply a nonnegative baseVersion.")
		return
	}
	if (restore && *in.Base == 0) || (in.MutationID != "" && !validRecordID.MatchString(in.MutationID)) || (in.UndoOf != "" && (r.Method != "DELETE" || in.MutationID == "" || !validRecordID.MatchString(in.UndoOf))) || (in.RestoreOf != "" && (!restore || !validRecordID.MatchString(in.RestoreOf))) {
		hostError(w, 400, "Supply a valid mutation ID and the expected deleted version when restoring.")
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
		if rec.Entry != nil && *in.Base > 0 && (rec.Entry.StatementMatch != "" || importedEntryID(id)) {
			in.Entry.StatementMatch = rec.Entry.sourceMatch()
		}
	}
	retry := exists && *in.Base == rec.Version-1 && ((in.Entry == nil && rec.Entry == nil) || (in.Entry != nil && rec.Entry != nil && in.Entry.samePayload(*rec.Entry)))
	if retry {
		if in.MutationID != "" && rec.MutationID != in.MutationID {
			if in.UndoOf != "" {
				versionConflict(w, rec.Version, rec.Entry == nil)
				return
			}
			sendJSON(w, 200, map[string]any{"version": rec.Version, "existing": true})
			return
		}
		versionResponse(w, rec.Version)
		return
	}
	isDeleted := exists && rec.Entry == nil
	if *in.Base != rec.Version || restore != isDeleted || (in.UndoOf != "" && rec.MutationID != in.UndoOf) || (in.RestoreOf != "" && (!rec.UndoDeletion || rec.MutationID != in.RestoreOf)) {
		versionConflict(w, rec.Version, exists && rec.Entry == nil)
		return
	}
	if !exists && in.Entry == nil {
		hostError(w, 404, "Entry not found.")
		return
	}
	// A same-ID backup restore already explicitly identified its tombstone.
	// Reimporting an undone statement still has to respect unrelated removals.
	if in.Entry != nil && ((!exists && in.Entry.isStatementEntry()) || in.RestoreOf != "") {
		if needed := indexManualRemovals(d.Entries).requiredReview(*in.Entry, in.RemovalReview); needed != "" {
			sendJSON(w, 409, map[string]any{"error": removalReviewReason, "version": rec.Version, "deleted": isDeleted, "removalReview": needed})
			return
		}
	}
	v := rec.Version + 1
	next := entryRecord{Entry: in.Entry, Version: v, MutationID: in.MutationID, UndoDeletion: in.UndoOf != ""}
	if in.Entry != nil {
		in.Entry.Version = v
		switch {
		case rec.DeletedImportMatch != "": // Restore the source identity from its tombstone.
			in.Entry.StatementMatch = rec.DeletedImportMatch
		case in.Entry.StatementMatch == "" && importedEntryID(id):
			in.Entry.StatementMatch = in.Entry.sourceMatch()
		}
	} else if !next.UndoDeletion {
		next.DeletedImportMatch = rec.Entry.sourceMatch()
	}
	d.Entries = maps.Clone(d.Entries)
	d.Entries[id] = next
	if err := h.store.save(d); err != nil {
		saveFailure(w)
		return
	}
	versionResponse(w, v)
}

func (h *financeHost) changePlan(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Plan       json.RawMessage `json:"plan"`
		Base       *int64          `json:"baseVersion"`
		MutationID string          `json:"mutationId,omitempty"`
	}
	if !readHostJSON(w, r, &in) {
		return
	}
	if in.Base == nil || *in.Base < 0 || len(in.Plan) == 0 || in.Plan[0] != '{' {
		hostError(w, 400, "Supply the plan and its nonnegative baseVersion.")
		return
	}
	if in.MutationID != "" && !validRecordID.MatchString(in.MutationID) {
		hostError(w, 400, "Invalid plan mutation ID.")
		return
	}
	h.store.mu.Lock()
	defer h.store.mu.Unlock()
	d := h.store.data
	// An earlier client may know only the forecasting fields. Decode into a
	// copy so omitted fields survive, and replace supplied collections in full.
	// Fresh map/slice storage keeps failed writes from changing the live ledger.
	next := d.Plan
	next.MonthlyLimits, next.RecurringEntries = nil, nil
	decoder := json.NewDecoder(bytes.NewReader(in.Plan))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&next); err != nil {
		hostError(w, 400, "The plan contains invalid fields or JSON.")
		return
	}
	if next.MonthlyLimits == nil {
		next.MonthlyLimits = d.Plan.MonthlyLimits
	}
	if next.RecurringEntries == nil {
		next.RecurringEntries = d.Plan.RecurringEntries
	}
	if err := next.validate(); err != nil {
		hostError(w, 400, err.Error())
		return
	}
	retry := d.PlanVersion > 0 && *in.Base == d.PlanVersion-1
	trackedCurrent := d.PlanVersion > 0 && in.MutationID != "" && *in.Base == d.PlanVersion
	if (retry || trackedCurrent) && reflect.DeepEqual(next, d.Plan) {
		if in.MutationID != "" && in.MutationID != d.PlanMutationID {
			sendJSON(w, 200, map[string]any{"version": d.PlanVersion, "existing": true})
		} else {
			versionResponse(w, d.PlanVersion)
		}
		return
	}
	if *in.Base != d.PlanVersion {
		versionConflict(w, d.PlanVersion, false)
		return
	}
	d.Plan = next
	d.PlanMutationID = in.MutationID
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
	addresses, _ := h.syncService.addresses()
	if len(addresses) == 0 {
		msg := "Enable phone sync on this PC first."
		if detail, _ := h.syncService.status()["error"].(string); detail != "" {
			msg = detail
		}
		hostError(w, 409, msg)
		return
	}
	urls := make([]string, 0, len(addresses))
	for _, a := range addresses {
		urls = append(urls, a.URL)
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
	sendJSON(w, 200, map[string]any{"url": urls[0], "urls": urls, "addresses": addresses, "discovery": discoveryFor(addresses), "fingerprint": h.fingerprint, "code": code, "expiresAt": until})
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
	discovery := h.syncService.discovery()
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
	sendJSON(w, 200, map[string]any{"token": token, "hostId": d.HostID, "discovery": discovery})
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
