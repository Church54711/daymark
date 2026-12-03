package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestDefaultProfileSelection(t *testing.T) {
	for _, tc := range []struct {
		name           string
		legacy, modern []string
		want           string
	}{
		{"fresh", nil, nil, "Daymark"},
		{"empty legacy folder", []string{}, nil, "Daymark"},
		{"modern exists", nil, []string{"ledger.v1"}, "Daymark"},
		{"legacy ledger", []string{"ledger.v1"}, nil, "TinaBudget"},
		{"legacy ledger and empty modern", []string{"ledger.v1"}, []string{}, "TinaBudget"},
		{"both have ledgers", []string{"ledger.v1"}, []string{"ledger.v1"}, "TinaBudget"},
		{"recoverable legacy ledger", []string{"ledger.v1.previous"}, []string{"ledger.v1"}, "TinaBudget"},
		{"modern ledger and incomplete legacy", []string{"host.lock"}, []string{"ledger.v1"}, "Daymark"},
		{"legacy with only offline records", []string{"Window/Default/cache"}, nil, "TinaBudget"},
		{"legacy with only credential", []string{"agent-grant.bin"}, []string{}, "TinaBudget"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			root := t.TempDir()
			t.Setenv("LOCALAPPDATA", root)
			for name, files := range map[string][]string{"Daymark": tc.modern, "TinaBudget": tc.legacy} {
				if files == nil {
					continue
				}
				dir := filepath.Join(root, name)
				if err := os.Mkdir(dir, 0700); err != nil {
					t.Fatal(err)
				}
				for _, file := range files {
					path := filepath.Join(dir, filepath.FromSlash(file))
					if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
						t.Fatal(err)
					}
					if err := os.WriteFile(path, []byte("fixture"), 0600); err != nil {
						t.Fatal(err)
					}
				}
			}
			dir, err := resolveProfileDir("")
			if err != nil || dir != filepath.Join(root, tc.want) {
				t.Fatalf("got %q, %v; want %s", dir, err, tc.want)
			}
			for name, files := range map[string][]string{"Daymark": tc.modern, "TinaBudget": tc.legacy} {
				if files == nil {
					if _, err := os.Stat(filepath.Join(root, name)); !errors.Is(err, os.ErrNotExist) {
						t.Fatal("discovery created or moved a profile", name)
					}
				}
			}
		})
	}
}

func TestProfileSelectionFailsClosedAndHonorsExplicitPath(t *testing.T) {
	for _, name := range []string{"TinaBudget", "Daymark"} {
		t.Run(name, func(t *testing.T) {
			root := t.TempDir()
			t.Setenv("LOCALAPPDATA", root)
			if err := os.WriteFile(filepath.Join(root, name), []byte("unexpected file"), 0600); err != nil {
				t.Fatal(err)
			}
			if dir, err := resolveProfileDir(""); err == nil || dir != "" {
				t.Fatalf("unsafe fallback to %s", dir)
			}
			explicit := filepath.Join(root, "explicit")
			dir, err := resolveProfileDir(explicit)
			if err != nil || dir != explicit {
				t.Fatal("explicit configuration was blocked by default discovery", dir, err)
			}
			entries, err := os.ReadDir(root)
			if err != nil || len(entries) != 1 {
				t.Fatal("failed resolution wrote to disk", err)
			}
		})
	}
	t.Setenv("LOCALAPPDATA", "relative-parent")
	if _, err := resolveProfileDir(""); err == nil {
		t.Fatal("missing absolute base resolved against the working directory")
	}
}

func TestProfileUpgradeKeepsLedgerIdentityAndExistingMCPGrant(t *testing.T) {
	root := t.TempDir()
	t.Setenv("LOCALAPPDATA", root)
	legacy := filepath.Join(root, "TinaBudget")
	modern := filepath.Join(root, "Daymark")
	old, err := openLedger(legacy)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = openLedger(modern); err != nil {
		t.Fatal(err)
	}
	d := old.data
	d.AgentToken = randomToken()
	d.AgentScope = "write"
	d.Devices["phone"] = pairedDevice{ID: "phone", TokenDigest: tokenDigest("fictional-token")}
	if err = old.save(d); err != nil {
		t.Fatal(err)
	}
	grant := mcpGrant{URL: "http://127.0.0.1:47831", Token: d.AgentToken, Scope: "write"}
	if err = aiWritePrivate(mcpGrantPath(legacy), grant); err != nil {
		t.Fatal(err)
	}
	_, pin, err := hostCertificate(legacy)
	if err != nil {
		t.Fatal(err)
	}
	for _, file := range []string{"ledger.v1", "sync-identity.v1", "agent-grant.bin"} {
		contents, err := os.ReadFile(filepath.Join(legacy, file))
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() {
			b, err := os.ReadFile(filepath.Join(legacy, file))
			if err != nil || !bytes.Equal(contents, b) {
				t.Errorf("%s changed during selection", file)
			}
		})
	}
	window := filepath.Join(legacy, "Window", "Default")
	if err = os.MkdirAll(window, 0700); err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(filepath.Join(window, "offline-fixture"), []byte("existing browser cache"), 0600); err != nil {
		t.Fatal(err)
	}
	selected, err := resolveProfileDir("")
	if err != nil {
		t.Fatal(err)
	}
	loaded, err := openLedger(selected)
	if err != nil {
		t.Fatal(err)
	}
	_, samePin, err := hostCertificate(selected)
	if err != nil {
		t.Fatal(err)
	}
	if loaded.data.HostID != d.HostID || loaded.data.AgentToken != d.AgentToken || loaded.data.Devices["phone"].TokenDigest != d.Devices["phone"].TokenDigest || samePin != pin {
		t.Fatal("existing identity or grants changed")
	}
	if b, err := os.ReadFile(filepath.Join(selected, "Window", "Default", "offline-fixture")); err != nil || string(b) != "existing browser cache" {
		t.Fatal("the desktop window would open a different profile", err)
	}
}

func TestConnectionsProvidesExplicitMCPProfile(t *testing.T) {
	if err := runAgentMCP(nil); err == nil || !strings.Contains(err.Error(), "Connections") {
		t.Fatal("MCP must require explicit profile configuration", err)
	}
	q := `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25"}}` + "\n" + `{"jsonrpc":"2.0","id":2,"method":"tools/list"}` + "\n"
	for _, p := range []struct {
		name  string
		scope string
	}{{"Daymark", "read"}, {"TinaBudget", "write"}} {
		t.Run(p.name, func(t *testing.T) {
			root := t.TempDir()
			t.Setenv("LOCALAPPDATA", root)
			expected := filepath.Join(root, p.name)
			if _, err := openLedger(expected); err != nil {
				t.Fatal(err)
			}
			grant := mcpGrant{URL: "http://127.0.0.1:47831", Token: randomToken(), Scope: p.scope}
			if err := aiWritePrivate(mcpGrantPath(expected), grant); err != nil {
				t.Fatal(err)
			}
			selected, err := resolveProfileDir("")
			if err != nil {
				t.Fatal(err)
			}
			config, err := agentClientConfig(selected)
			if err != nil {
				t.Fatal(err)
			}
			server := config["mcpServers"].(map[string]any)["daymark"].(map[string]any)
			args := server["args"].([]string)
			if len(args) != 3 || args[0] != "-mcp" || args[1] != "-profile" || args[2] != expected {
				t.Fatalf("unexpected MCP configuration: %v", args)
			}
			var out bytes.Buffer
			connector := mcpServer{dir: args[2]}
			if err = connector.serve(strings.NewReader(q), &out); err != nil {
				t.Fatal(err)
			}
			lines := strings.Split(strings.TrimSpace(out.String()), "\n")
			if len(lines) != 2 {
				t.Fatal("unexpected MCP response", out.String())
			}
			var response struct {
				Result struct{ Tools []struct{ Name string } }
			}
			if err = json.Unmarshal([]byte(lines[1]), &response); err != nil || len(response.Result.Tools) == 0 {
				t.Fatal("MCP could not list tools", err)
			}
			write := false
			for _, tool := range response.Result.Tools {
				if tool.Name == "save_entry" {
					write = true
				}
			}
			if write != (p.scope == "write") {
				t.Fatalf("MCP selected the wrong grant for %s", p.name)
			}
		})
	}
}
