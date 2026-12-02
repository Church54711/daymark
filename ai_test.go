package main

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

type aiRoundTrip func(*http.Request) (*http.Response, error)

func (f aiRoundTrip) RoundTrip(req *http.Request) (*http.Response, error) { return f(req) }

func TestAIProviderContracts(t *testing.T) {
	for _, provider := range []string{"local", "openai", "claude"} {
		t.Run(provider, func(t *testing.T) {
			s := aiService{dir: t.TempDir()}
			var received int
			mock := &http.Client{Transport: aiRoundTrip(func(r *http.Request) (*http.Response, error) {
				received++
				var body map[string]any
				if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
					t.Fatal(err)
				}
				if body["model"] != "fixture-model" {
					t.Fatal("model was not forwarded")
				}
				payload, _ := json.Marshal(body)
				if !bytes.Contains(payload, []byte("Budget example")) || !bytes.Contains(payload, []byte("exampleContext")) {
					t.Fatal("missing selected inputs")
				}
				result := ""
				switch provider {
				case "openai":
					if r.URL.String() != "https://api.openai.com/v1/responses" || r.Header.Get("Authorization") != "Bearer fixture-key" || body["store"] != false {
						t.Fatal("unexpected OpenAI protocol")
					}
					result = `{"output":[{"type":"reasoning"},{"type":"message","content":[{"type":"output_text","text":"Answer."}]}]}`
				case "claude":
					if r.URL.String() != "https://api.anthropic.com/v1/messages" || r.Header.Get("x-api-key") != "fixture-key" || r.Header.Get("anthropic-version") != "2023-06-01" {
						t.Fatal("unexpected Claude protocol")
					}
					result = `{"content":[{"type":"thinking","thinking":"hidden"},{"type":"text","text":"Answer."}]}`
				default:
					if r.URL.String() != "http://127.0.0.1:1444/v1/chat/completions" {
						t.Fatal("unexpected local endpoint", r.URL)
					}
					result = `{"choices":[{"message":{"content":"Answer."}}]}`
				}
				return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(result))}, nil
			})}
			if provider == "local" {
				s.local = mock
			} else {
				s.cloud = mock
			}
			mux := http.NewServeMux()
			mux.HandleFunc("/api/ai/config", s.config)
			mux.HandleFunc("/api/ai/ask", s.ask)
			server := httptest.NewServer(mux)
			defer server.Close()
			save := hostCall(t, server.Client(), "PUT", server.URL+"/api/ai/config", "", mcpField{"provider": provider, "model": "fixture-model", "apiKey": "fixture-key", "endpoint": "http://localhost:1444/v1"}, 200)
			public, _ := json.Marshal(save)
			if bytes.Contains(public, []byte("fixture-key")) {
				t.Fatal("key leaked in response")
			}
			if runtime.GOOS == "windows" {
				disk, err := os.ReadFile(filepath.Join(s.dir, "ai-settings.bin"))
				if err != nil || bytes.Contains(disk, []byte("fixture-key")) {
					t.Fatal("key stored as plain text")
				}
			}
			p := save["profiles"].(map[string]any)[provider].(map[string]any)
			q := mcpField{"provider": provider, "model": "wrong-model", "endpoint": p["endpoint"], "question": "Budget example", "context": mcpField{"exampleContext": "selected"}}
			hostCall(t, server.Client(), "POST", server.URL+"/api/ai/ask", "", q, 409)
			q["model"] = "fixture-model"
			answer := hostCall(t, server.Client(), "POST", server.URL+"/api/ai/ask", "", q, 200)
			if answer["answer"] != "Answer." || received != 1 {
				t.Fatal("incorrect user-visible answer or premature provider request")
			}
		})
	}
}

func TestAILocalAllowlist(t *testing.T) {
	for _, s := range []string{"https://example.com/v1", "http://example.localhost:1234", "ftp://127.0.0.1/v1", "http://user@127.0.0.1/v1", "http://127.0.0.1/api/agent", "http://127.0.0.1/v1?secret=1", "http://10.2.3.4/v1"} {
		if _, err := aiLocalURL(s); err == nil {
			t.Fatal(s)
		}
	}
	for _, s := range []string{"http://[::1]:8080/v1", "https://127.0.0.1:11434", "http://localhost:1234/v1/"} {
		if _, err := aiLocalURL(s); err != nil {
			t.Fatal(err)
		}
	}
}

func TestAIModelDiscoveryIsLocalAndKeyBound(t *testing.T) {
	s := newAIService(t.TempDir())
	if s.local.Transport.(*http.Transport).Proxy != nil || s.cloud.Transport.(*http.Transport).Proxy == nil {
		t.Fatal("local and cloud proxy routing must differ")
	}
	var firstAuth, secondAuth string
	models := func(seen *string) *httptest.Server {
		return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			*seen = r.Header.Get("Authorization")
			if r.Method != "GET" || r.URL.Path != "/v1/models" || r.ContentLength > 0 {
				t.Fatal("unexpected discovery request")
			}
			io.WriteString(w, `{"data":[{"id":"zulu"},{"id":"alpha"},{"id":"alpha"},{"id":""}]}`)
		}))
	}
	a, b := models(&firstAuth), models(&secondAuth)
	defer a.Close()
	defer b.Close()
	mux := http.NewServeMux()
	mux.HandleFunc("/api/ai/models", s.models)
	mux.HandleFunc("/api/ai/config", s.config)
	settings := httptest.NewServer(mux)
	defer settings.Close()
	hostCall(t, settings.Client(), "PUT", settings.URL+"/api/ai/config", "", mcpField{"provider": "local", "model": "alpha", "endpoint": a.URL, "apiKey": "fixture-local"}, 200)
	result := hostCall(t, settings.Client(), "POST", settings.URL+"/api/ai/models", "", mcpField{"endpoint": a.URL + "/v1/"}, 200)
	if firstAuth != "Bearer fixture-local" || len(result["models"].([]any)) != 2 || result["models"].([]any)[0] != "alpha" {
		t.Fatal("model discovery did not normalize local records")
	}
	hostCall(t, settings.Client(), "POST", settings.URL+"/api/ai/models", "", mcpField{"endpoint": b.URL}, 200)
	if secondAuth != "" {
		t.Fatal("saved key crossed endpoints")
	}
	hostCall(t, settings.Client(), "POST", settings.URL+"/api/ai/models", "", mcpField{"endpoint": "https://example.invalid/v1"}, 400)
	hostCall(t, settings.Client(), "POST", settings.URL+"/api/ai/models", "", mcpField{"endpoint": a.URL, "context": "ledger info"}, 400)
	save := hostCall(t, settings.Client(), "PUT", settings.URL+"/api/ai/config", "", mcpField{"provider": "local", "model": "alpha", "endpoint": b.URL}, 200)
	if save["profiles"].(map[string]any)["local"].(map[string]any)["hasKey"] != false {
		t.Fatal("endpoint change retained the prior server key")
	}
}

func TestMCPWireAndLedger(t *testing.T) {
	f := testHost(t)
	base := f.desk.URL
	grant := hostCall(t, f.desk.Client(), "GET", base+"/api/agent", f.h.session, nil, 200)
	s := aiService{dir: f.h.dataDir}
	mux := http.NewServeMux()
	mux.HandleFunc("/api/ai/agent-config", s.agentConfig)
	setup := httptest.NewServer(mux)
	defer setup.Close()
	setupURL := setup.URL + "/api/ai/agent-config"
	result := hostCall(t, setup.Client(), "POST", setupURL, "", mcpField{"url": grant["url"], "token": grant["token"]}, 200)
	if result["enabled"] != true {
		t.Fatal("MCP grant not persisted")
	}
	enc, _ := json.Marshal(result)
	if bytes.Contains(enc, []byte(grant["token"].(string))) {
		t.Fatal("token exposed in MCP config")
	}
	if err := os.WriteFile(filepath.Join(s.dir, "runtime.json"), []byte(`{"origin":"`+base+`"}`), 0600); err != nil {
		t.Fatal(err)
	}
	m := mcpServer{dir: s.dir}
	call := func(name string, data any) json.RawMessage {
		t.Helper()
		args, _ := json.Marshal(data)
		result, err := m.call(name, args)
		if err != nil {
			t.Fatal(err)
		}
		return result
	}
	entry := mcpField{"id": "test-1", "label": "Tea", "date": "2024-02-29", "kind": "expense", "category": "coffee", "amountCents": 450}
	call("save_entry", mcpField{"entry": entry, "baseVersion": 0})
	if !bytes.Contains(call("list_entries", mcpField{"from": "2024-02-29", "limit": 1}), []byte("Tea")) {
		t.Fatal("missing entry")
	}
	if !bytes.Contains(call("spending_summary", mcpField{}), []byte(`"coffee":450`)) {
		t.Fatal("wrong totals")
	}
	plan := call("get_plan", mcpField{})
	var p struct {
		Plan    map[string]any `json:"plan"`
		Version int64          `json:"planVersion"`
	}
	json.Unmarshal(plan, &p)
	p.Plan["startingCents"] = 1234
	p.Plan["accountType"] = "roth"
	call("save_plan", mcpField{"plan": p.Plan, "baseVersion": p.Version})
	if !bytes.Contains(call("get_plan", mcpField{}), []byte(`"startingCents":1234`)) {
		t.Fatal("plan not updated")
	}
	call("delete_entry", mcpField{"id": "test-1", "baseVersion": 1})
	if !bytes.Contains(call("list_entries", mcpField{}), []byte(`"total":0`)) {
		t.Fatal("delete not applied")
	}
	lines := []string{
		`{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18"}}`,
		`{"jsonrpc":"2.0","method":"notifications/initialized"}`,
		`{"jsonrpc":"2.0","id":2,"method":"tools/list"}`,
		`{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"list_entries","arguments":{}}}`,
	}
	var out bytes.Buffer
	if err := m.serve(strings.NewReader(strings.Join(lines, "\n")), &out); err != nil {
		t.Fatal(err)
	}
	replies := strings.Split(strings.TrimSpace(out.String()), "\n")
	if len(replies) != 3 || !strings.Contains(replies[0], "2025-06-18") || !strings.Contains(replies[1], "save_entry") || !strings.Contains(replies[2], "total") {
		t.Fatal("invalid MCP responses", replies)
	}
	// A legitimate host restart can assign a new port. Prove possession of
	// the current grant before releasing the token to that TCP connection.
	moved := httptest.NewUnstartedServer(f.h.handler(true))
	f.h.desktopAddr = moved.Listener.Addr().String()
	moved.Start()
	defer moved.Close()
	if err := os.WriteFile(filepath.Join(s.dir, "runtime.json"), []byte(`{"origin":"`+moved.URL+`"}`), 0600); err != nil {
		t.Fatal(err)
	}
	call("get_plan", mcpField{})
	var disclosures int
	impostor := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "" || r.URL.Path != "/api/agent/proof" {
			disclosures++
		}
		w.Header().Set("X-Daymark-Proof", strings.Repeat("00", 32))
		w.WriteHeader(http.StatusNoContent)
	}))
	defer impostor.Close()
	if err := os.WriteFile(filepath.Join(s.dir, "runtime.json"), []byte(`{"origin":"`+impostor.URL+`"}`), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := m.call("get_plan", nil); err == nil || disclosures != 0 {
		t.Fatal("unverified endpoint received a credential or ledger call")
	}
	f.h.desktopAddr = f.desk.Listener.Addr().String()
	if err := os.WriteFile(filepath.Join(s.dir, "runtime.json"), []byte(`{"origin":"`+base+`"}`), 0600); err != nil {
		t.Fatal(err)
	}
	hostCall(t, f.desk.Client(), "POST", base+"/api/agent/revoke", f.h.session, nil, 200)
	if _, err := m.call("get_plan", nil); err == nil {
		t.Fatal("revoked client still has access")
	}
	hostCall(t, setup.Client(), "DELETE", setupURL, "", nil, 200)
	if _, err := os.Stat(mcpGrantPath(s.dir)); !os.IsNotExist(err) {
		t.Fatal("stored grant was not removed")
	}
}
