package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestAgentScopesAndLegacy(t *testing.T) {
	f := testHost(t)
	dir := f.h.dataDir
	call := func(method, path, token string, body any, status int) map[string]any {
		t.Helper()
		return hostCall(t, f.desk.Client(), method, f.desk.URL+path, token, body, status)
	}
	admin := f.h.session
	status := call("GET", "/api/agent/status", admin, nil, 200)
	if status["enabled"] != false || status["scope"] != "" {
		t.Fatal("fresh ledger granted access")
	}
	call("GET", "/api/agent", admin, nil, 409)
	call("PUT", "/api/agent", admin, map[string]string{"scope": "invalid"}, 400)
	if f.h.store.data.AgentToken != "" {
		t.Fatal("invalid request granted access")
	}
	call("PUT", "/api/agent", admin, map[string]string{"scope": "read"}, 200)
	read := call("GET", "/api/agent", admin, nil, 200)["token"].(string)
	call("GET", "/api/state", read, nil, 200)
	for _, request := range [][2]string{{"PUT", "/api/entries/x"}, {"DELETE", "/api/entries/x"}, {"PUT", "/api/restore/x"}, {"POST", "/api/import"}, {"PUT", "/api/plan"}, {"PUT", "/api/agent"}, {"POST", "/api/host/quit"}, {"GET", "/api/ai/config"}, {"GET", "/api/agent"}} {
		fault := call(request[0], request[1], read, map[string]any{}, 403)
		if !strings.Contains(fault["error"].(string), "analysis-only") {
			t.Fatal("missing scope explanation", request)
		}
	}
	if err := os.WriteFile(filepath.Join(dir, "runtime.json"), []byte(`{"origin":"`+f.desk.URL+`"}`), 0600); err != nil {
		t.Fatal(err)
	}
	mcp := mcpServer{dir: dir}
	if len(mcp.availableTools()) != 3 {
		t.Fatal("analysis-only MCP advertised mutations")
	}
	_, err := mcp.call("delete_entry", json.RawMessage(`{"id":"x","baseVersion":2}`))
	if err == nil || !strings.Contains(err.Error(), "analysis-only") {
		t.Fatal("stale MCP tool lacked permission feedback", err)
	}
	call("PUT", "/api/agent", admin, map[string]string{"scope": "write"}, 200)
	write := call("GET", "/api/agent", admin, nil, 200)["token"].(string)
	if write == read || len(mcp.availableTools()) != 6 {
		t.Fatal("upgrade did not rotate or expose edit tools")
	}
	call("GET", "/api/state", read, nil, 401)
	call("PUT", "/api/plan", write, map[string]any{"plan": map[string]int{"startingCents": 555}, "baseVersion": 0}, 200)
	call("PUT", "/api/agent", admin, map[string]string{"scope": "write"}, 200)
	if call("GET", "/api/agent", admin, nil, 200)["token"] != write {
		t.Fatal("same scope unexpectedly rotated")
	}
	call("PUT", "/api/agent", admin, map[string]string{"scope": "read"}, 200)
	call("GET", "/api/state", write, nil, 401)
	f.h.store.mu.Lock()
	d := f.h.store.data
	d.AgentScope = ""
	d.AgentToken = "legacy-fixture"
	err = f.h.store.save(d)
	f.h.store.mu.Unlock()
	if err != nil {
		t.Fatal(err)
	}
	call("GET", "/api/state", "legacy-fixture", nil, 200)
	call("PUT", "/api/plan", "legacy-fixture", map[string]any{"plan": map[string]int{"startingCents": 777}, "baseVersion": 1}, 200)
	if call("GET", "/api/agent/status", admin, nil, 200)["scope"] != "write" {
		t.Fatal("legacy explicit edit grant lost")
	}
	call("POST", "/api/agent/revoke", admin, nil, 200)
	call("GET", "/api/state", "legacy-fixture", nil, 401)
}
