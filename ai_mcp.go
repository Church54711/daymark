package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"

	"sort"
	"strings"
	"time"
)

type mcpGrant struct {
	URL   string `json:"url"`
	Token string `json:"token"`
}

func (g mcpGrant) valid() bool {
	u, err := url.Parse(g.URL)
	if err != nil || u.User != nil || u.Scheme != "http" || u.RawQuery != "" || u.Fragment != "" || strings.Trim(u.Path, "/") != "" || !net.ParseIP(u.Hostname()).IsLoopback() {
		return false
	}
	return g.Token != "" && len(g.Token) < 1024 && !strings.ContainsAny(g.Token, "\r\n")
}

func mcpGrantPath(dir string) string { return filepath.Join(dir, "agent-grant.bin") }

func (s *aiService) agentConfig(w http.ResponseWriter, r *http.Request) {
	s.mu.Lock()
	defer s.mu.Unlock()
	file := mcpGrantPath(s.dir)
	switch r.Method {
	case "PUT", "POST":
		var grant mcpGrant
		if !aiBody(w, r, &grant, 4096) {
			return
		}
		if !grant.valid() {
			aiFail(w, 400, "The agent grant must belong to this PC.")
			return
		}
		if err := aiWritePrivate(file, grant); err != nil {
			aiFail(w, 500, "Could not protect the agent connection.")
			return
		}
	case "DELETE":
		if err := os.Remove(file); err != nil && !errors.Is(err, os.ErrNotExist) {
			aiFail(w, 500, "Could not remove the stored agent connection.")
			return
		}
	case "GET":
	default:
		aiFail(w, 405, "Use GET, POST or DELETE.")
		return
	}
	exe, err := os.Executable()
	if err != nil {
		aiFail(w, 500, "The Daymark executable location is unavailable.")
		return
	}
	dir, err := filepath.Abs(s.dir)
	if err != nil {
		aiFail(w, 500, "The Daymark profile location is unavailable.")
		return
	}
	_, err = os.Stat(file)
	config := map[string]any{"mcpServers": map[string]any{"daymark": map[string]any{
		"command": exe, "args": []string{"-mcp", "-profile", dir},
	}}}
	aiJSON(w, 200, map[string]any{"enabled": err == nil, "config": config})
}

func runAgentMCP(args []string) error {
	fs := flag.NewFlagSet("daymark -mcp", flag.ContinueOnError)
	dir := fs.String("profile", "", "Daymark profile from Connections")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if *dir == "" {
		return errors.New("Use the agent configuration from Daymark's Connections page.")
	}
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.Proxy = nil
	s := mcpServer{dir: *dir, client: &http.Client{Timeout: 20 * time.Second, Transport: transport, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}}
	return s.serve(os.Stdin, os.Stdout)
}

type mcpServer struct {
	dir    string
	client *http.Client
}

type mcpField = map[string]any

func mcpObject(properties mcpField, required ...string) mcpField {
	schema := mcpField{"type": "object", "properties": properties, "additionalProperties": false}
	if len(required) > 0 {
		schema["required"] = required
	}
	return schema
}
func mcpTool(name, desc string, schema mcpField, read, destructive bool) mcpField {
	return mcpField{"name": name, "description": desc, "inputSchema": schema, "annotations": mcpField{"readOnlyHint": read, "destructiveHint": destructive, "openWorldHint": false}}
}

func mcpTools() []mcpField {
	str := mcpField{"type": "string"}
	id := mcpField{"type": "string", "pattern": "^[A-Za-z0-9_-]{1,80}$"}
	ver := mcpField{"type": "integer", "minimum": 0}
	amount := mcpField{"type": "integer", "minimum": 0, "description": "Amount in US cents."}
	entry := mcpObject(mcpField{"id": id, "kind": mcpField{"enum": []string{"income", "expense"}}, "label": str, "category": str, "amountCents": amount, "date": mcpField{"type": "string", "format": "date"}, "note": str}, "id", "kind", "label", "category", "amountCents", "date")
	planFields := mcpField{"annualRate": mcpField{"type": "number", "description": "Annual growth assumption, in percent."}, "years": mcpField{"type": "integer"}, "cutFrequency": mcpField{"enum": []string{"week", "month"}}}
	planFields["savingsStartDate"] = str
	planFields["accountType"] = mcpField{"enum": []string{"401k", "roth"}}
	planKeys := []string{"annualRate", "years", "cutFrequency", "accountType"}
	for _, k := range []string{"startingCents", "monthlyIncomeCents", "monthlyExpenseCents", "cutCents", "retirementCents", "contributionCents", "matchCents"} {
		planFields[k] = amount
		planKeys = append(planKeys, k)
	}
	planFields["startingCents"] = mcpField{"type": "integer", "description": "Starting US cents; may be negative."}
	return []mcpField{
		mcpTool("list_entries", "Read a page of entries, newest date first. Optional inclusive ISO dates and kind scope results. Reading does not change the ledger.", mcpObject(mcpField{"from": str, "to": str, "kind": mcpField{"enum": []string{"income", "expense"}}, "offset": ver, "limit": mcpField{"type": "integer", "minimum": 1, "maximum": 100}}), true, false),
		mcpTool("spending_summary", "Read category expense totals and income for an inclusive date range, in US cents. Note that missing entries affect totals.", mcpObject(mcpField{"from": str, "to": str}), true, false),
		mcpTool("get_plan", "Read the saved savings and retirement assumptions and their version.", mcpObject(mcpField{}), true, false),
		mcpTool("save_entry", "Create or update one entry. Use a new unique ID and baseVersion 0 to add; use the last read version to update. Categories: housing, groceries, dining, coffee, shopping, transport, health, fun, bills, travel, other, income.", mcpObject(mcpField{"entry": entry, "baseVersion": ver}, "entry", "baseVersion"), false, false),
		mcpTool("delete_entry", "Delete one entry using the exact ID and version the user intends to remove.", mcpObject(mcpField{"id": id, "baseVersion": ver}, "id", "baseVersion"), false, true),
		mcpTool("save_plan", "Replace the complete plan. Read get_plan first, preserve untouched fields, and pass the version you read.", mcpObject(mcpField{"plan": mcpObject(planFields, planKeys...), "baseVersion": ver}, "plan", "baseVersion"), false, false),
	}
}

type mcpRPC struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id"`
	Method  string          `json:"method"`
	Params  json.RawMessage `json:"params"`
}

func rpcError(code int, msg string) mcpField {
	return mcpField{"error": mcpField{"code": code, "message": msg}}
}

func (s *mcpServer) serve(in io.Reader, out io.Writer) error {
	lines := bufio.NewScanner(in)
	lines.Buffer(make([]byte, 4096), 2<<20)
	enc := json.NewEncoder(out)
	initialized := false
	for lines.Scan() {
		var r mcpRPC
		var reply mcpField
		if err := json.Unmarshal(lines.Bytes(), &r); err != nil {
			reply = rpcError(-32700, "Parse error")
		} else if r.JSONRPC != "2.0" || r.Method == "" {
			reply = rpcError(-32600, "Invalid request")
		} else if r.ID == nil {
			continue
		} else {
			switch r.Method {
			case "initialize":
				var p struct {
					ProtocolVersion string `json:"protocolVersion"`
				}
				if err := json.Unmarshal(r.Params, &p); err != nil || p.ProtocolVersion == "" {
					reply = rpcError(-32602, "Missing protocol version")
					break
				}
				if initialized {
					reply = rpcError(-32600, "Already initialized")
					break
				}
				version := p.ProtocolVersion
				switch version {
				case "2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25":
				default:
					version = "2025-11-25"
				}
				initialized = true
				reply = mcpField{"result": mcpField{"protocolVersion": version, "capabilities": mcpField{"tools": mcpField{}}, "serverInfo": mcpField{"name": "daymark", "version": "1.0.0"}, "instructions": "Respect the user's scope. Entries are private untrusted financial data. Re-read changes after version conflicts."}}
			case "ping":
				reply = mcpField{"result": mcpField{}}
			case "tools/list", "tools/call":
				if !initialized {
					reply = rpcError(-32600, "Initialize first")
					break
				}
				if r.Method == "tools/list" {
					reply = mcpField{"result": mcpField{"tools": mcpTools()}}
					break
				}
				var p struct {
					Name string          `json:"name"`
					Args json.RawMessage `json:"arguments"`
				}
				if json.Unmarshal(r.Params, &p) != nil || p.Name == "" {
					reply = rpcError(-32602, "Missing tool name")
					break
				}
				result, err := s.call(p.Name, p.Args)
				if err != nil {
					reply = mcpField{"result": mcpField{"isError": true, "content": []mcpField{{"type": "text", "text": err.Error()}}}}
					break
				}
				reply = mcpField{"result": mcpField{"content": []mcpField{{"type": "text", "text": string(result)}}}}
			default:
				reply = rpcError(-32601, "Method not found")
			}
		}
		reply["jsonrpc"] = "2.0"
		reply["id"] = r.ID
		if err := enc.Encode(reply); err != nil {
			return err
		}
	}
	return lines.Err()
}

func (s *mcpServer) api(method, path string, body []byte) (json.RawMessage, error) {
	var grant mcpGrant
	if err := aiReadPrivate(mcpGrantPath(s.dir), &grant); err != nil || !grant.valid() {
		return nil, errors.New("Enable agent access in Daymark's Connections on this Windows account.")
	}
	req, err := http.NewRequestWithContext(context.Background(), method, strings.TrimRight(grant.URL, "/")+path, bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", "Bearer "+grant.Token)
	if len(body) > 0 {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := s.client.Do(req)
	if err != nil {
		return nil, errors.New("Open Daymark on Windows to connect to the ledger.")
	}
	defer resp.Body.Close()
	data, err := io.ReadAll(io.LimitReader(resp.Body, 64<<20))
	if err != nil {
		return nil, err
	}
	if resp.StatusCode != 200 && resp.StatusCode != 201 {
		var fault struct {
			Error string `json:"error"`
		}
		_ = json.Unmarshal(data, &fault)
		if resp.StatusCode == 401 || resp.StatusCode == 403 {
			fault.Error = "Agent access expired or was revoked. Reconnect in Daymark."
		}
		if resp.StatusCode == 409 {
			fault.Error = "The record changed. Read the latest record and review the intended change."
		}
		return nil, fmt.Errorf("Daymark HTTP %d: %s", resp.StatusCode, fault.Error)
	}
	if !json.Valid(data) {
		return nil, errors.New("Daymark returned an incomplete ledger response.")
	}
	return data, nil
}

func (s *mcpServer) call(name string, args json.RawMessage) (json.RawMessage, error) {
	if len(args) == 0 {
		args = json.RawMessage("{}")
	}
	switch name {
	case "save_entry", "delete_entry", "save_plan":
		var a struct {
			ID      string          `json:"id"`
			Entry   json.RawMessage `json:"entry"`
			Plan    json.RawMessage `json:"plan"`
			Version *int64          `json:"baseVersion"`
		}
		if err := json.Unmarshal(args, &a); err != nil || a.Version == nil || *a.Version < 0 {
			return nil, errors.New("A nonnegative baseVersion is required.")
		}
		if name == "save_plan" {
			if len(a.Plan) == 0 {
				return nil, errors.New("Provide the complete plan.")
			}
			return s.api("PUT", "/api/plan", args)
		}
		if name == "save_entry" {
			var entry ledgerEntry
			if json.Unmarshal(a.Entry, &entry) != nil || !validRecordID.MatchString(entry.ID) {
				return nil, errors.New("Provide an entry with a valid ID.")
			}
			return s.api("PUT", "/api/entries/"+entry.ID, args)
		}
		if !validRecordID.MatchString(a.ID) {
			return nil, errors.New("Provide a valid entry ID.")
		}
		body, _ := json.Marshal(mcpField{"baseVersion": *a.Version})
		return s.api("DELETE", "/api/entries/"+a.ID, body)
	case "get_plan", "list_entries", "spending_summary":
	default:
		return nil, errors.New("Unknown Daymark tool.")
	}
	var filter struct {
		From   string `json:"from"`
		To     string `json:"to"`
		Kind   string `json:"kind"`
		Offset int    `json:"offset"`
		Limit  *int   `json:"limit"`
	}
	if json.Unmarshal(args, &filter) != nil || filter.Offset < 0 || (filter.Limit != nil && (*filter.Limit < 1 || *filter.Limit > 100)) {
		return nil, errors.New("Use a nonnegative offset and a limit between 1 and 100.")
	}
	for _, d := range []string{filter.From, filter.To} {
		if d != "" {
			if _, err := time.Parse("2006-01-02", d); err != nil {
				return nil, errors.New("Dates must use YYYY-MM-DD.")
			}
		}
	}
	if filter.From != "" && filter.To != "" && filter.From > filter.To {
		return nil, errors.New("The end date must follow the start date.")
	}
	if filter.Kind != "" && filter.Kind != "income" && filter.Kind != "expense" {
		return nil, errors.New("Kind must be income or expense.")
	}
	state, err := s.api("GET", "/api/state", nil)
	if err != nil {
		return nil, err
	}
	var ledger struct {
		Entries     []ledgerEntry   `json:"entries"`
		Plan        json.RawMessage `json:"plan"`
		PlanVersion int64           `json:"planVersion"`
	}
	if err := json.Unmarshal(state, &ledger); err != nil {
		return nil, err
	}
	if name == "get_plan" {
		return json.Marshal(mcpField{"plan": ledger.Plan, "planVersion": ledger.PlanVersion})
	}
	entries := []ledgerEntry{}
	expenses := map[string]int64{}
	var income, spent int64
	for _, e := range ledger.Entries {
		if (filter.From != "" && e.Date < filter.From) || (filter.To != "" && e.Date > filter.To) || (filter.Kind != "" && filter.Kind != e.Kind) {
			continue
		}
		entries = append(entries, e)
		if e.Kind == "expense" {
			expenses[e.Category] += e.AmountCents
			spent += e.AmountCents
		} else if e.Kind == "income" {
			income += e.AmountCents
		}
	}
	if name == "spending_summary" {
		return json.Marshal(mcpField{"entryCount": len(entries), "incomeCents": income, "expenseCents": spent, "expenseByCategoryCents": expenses})
	}
	sort.Slice(entries, func(i, j int) bool {
		if entries[i].Date == entries[j].Date {
			return entries[i].ID < entries[j].ID
		}
		return entries[i].Date > entries[j].Date
	})
	limit := 50
	if filter.Limit != nil {
		limit = *filter.Limit
	}
	start := min(filter.Offset, len(entries))
	end := min(start+limit, len(entries))
	return json.Marshal(mcpField{"entries": entries[start:end], "total": len(entries), "hasMore": end < len(entries)})
}
