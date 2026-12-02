package main

import (
	"errors"
	"net/http"
	"os"
)

// Profiles created before scoped permissions granted ledger editing explicitly.
// Honor that grant, while interpreting unrecognized future scopes as read-only.
func agentAccess(d ledgerFile) string {
	if d.AgentToken == "" {
		return ""
	}
	if d.AgentScope == "" || d.AgentScope == "write" {
		return "write"
	}
	return "read"
}

func (h *financeHost) manageAgent(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Scope string `json:"scope"`
	}
	if r.Method == "PUT" {
		if !readHostJSON(w, r, &in) {
			return
		}
		if in.Scope != "read" && in.Scope != "write" {
			hostError(w, 400, "Choose Analysis only or Read and edit.")
			return
		}
	}
	h.agentMu.Lock()
	defer h.agentMu.Unlock()
	h.store.mu.Lock()
	defer h.store.mu.Unlock()
	d := h.store.data
	url := "http://" + h.desktopAddr
	path := mcpGrantPath(h.dataDir)
	if r.Method == "GET" && r.URL.Path == "/api/agent" {
		if d.AgentToken == "" {
			hostError(w, 409, "Set up agent access before revealing a token.")
			return
		}
		exe, _ := os.Executable()
		sendJSON(w, 200, map[string]string{"url": url, "token": d.AgentToken, "scope": agentAccess(d), "executable": exe, "profile": h.dataDir})
		return
	}
	if r.URL.Path == "/api/agent/revoke" {
		d.AgentToken = ""
		d.AgentScope = ""
		if err := h.store.save(d); err != nil {
			saveFailure(w)
			return
		}
		if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
			hostError(w, 500, "Access was revoked, but Daymark could not remove the inactive local credential file.")
			return
		}
		sendJSON(w, 200, map[string]bool{"ok": true})
		return
	}
	config, err := agentClientConfig(h.dataDir)
	if err != nil {
		hostError(w, 500, "Could not locate the installed agent configuration.")
		return
	}
	if r.Method == "PUT" {
		changed := d.AgentToken == "" || agentAccess(d) != in.Scope
		if changed {
			d.AgentToken = randomToken()
		}
		d.AgentScope = in.Scope
		grant := mcpGrant{URL: url, Token: d.AgentToken, Scope: in.Scope}
		// Prepare the protected connector before publishing the new token.
		// The host stays authoritative if persistence fails.
		if err := aiWritePrivate(path, grant); err != nil {
			hostError(w, 500, "Could not save the protected agent credential.")
			return
		}
		if changed || h.store.data.AgentScope != d.AgentScope {
			if err := h.store.save(d); err != nil {
				old := h.store.data
				if old.AgentToken != "" {
					_ = aiWritePrivate(path, mcpGrant{URL: url, Token: old.AgentToken, Scope: agentAccess(old)})
				} else {
					_ = os.Remove(path)
				}
				saveFailure(w)
				return
			}
		}
	}
	sendJSON(w, 200, map[string]any{"enabled": d.AgentToken != "", "scope": agentAccess(d), "config": config})
}
