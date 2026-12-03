package main

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestPlaidHostedLinkAndTransactions(t *testing.T) {
	var endpoints []string
	var ready, rejectRemove, excessive bool
	provider := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "POST" || r.Header.Get("PLAID-SECRET") != "appsecret" || r.Header.Get("PLAID-CLIENT-ID") != "appid" {
			t.Errorf("incorrect Plaid request auth or method")
		}
		var body map[string]any
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Error(err)
		}
		endpoints = append(endpoints, r.URL.Path)
		switch r.URL.Path {
		case "/link/token/create":
			if body["client_name"] != "Daymark" || body["hosted_link"] == nil || body["products"].([]any)[0] != "transactions" {
				t.Error("incorrect product request")
			}
			sendJSON(w, 200, map[string]any{"link_token": "link-private", "hosted_link_url": "https://secure.plaid.com/hl/fictional", "expiration": time.Now().Add(30 * time.Minute)})
		case "/link/token/get":
			if body["link_token"] != "link-private" {
				t.Error("wrong Link session")
			}
			if !ready {
				fmt.Fprint(w, `{"link_sessions":[]}`)
				return
			}
			fmt.Fprint(w, `{"link_sessions":[{"results":{"item_add_results":[{"public_token":"public-private","institution":{"name":"Fictional Bank"}}]}}]}`)
		case "/item/public_token/exchange":
			if body["public_token"] != "public-private" {
				t.Error("wrong exchange")
			}
			fmt.Fprint(w, `{"item_id":"item-private","access_token":"access-private"}`)
		case "/transactions/get":
			if body["access_token"] != "access-private" || body["start_date"] != "2026-01-01" {
				t.Error("wrong transaction request")
			}
			if excessive {
				fmt.Fprint(w, `{"total_transactions":5001,"transactions":[]}`)
				return
			}
			offset := int(body["options"].(map[string]any)["offset"].(float64))
			if offset == 0 {
				fmt.Fprint(w, `{"total_transactions":6,"transactions":[
    {"transaction_id":"g","date":"2026-01-07","amount":19.99,"iso_currency_code":"USD","merchant_name":"Grocer","personal_finance_category":{"primary":"FOOD_AND_DRINK","detailed":"FOOD_AND_DRINK_GROCERIES"}},
    {"transaction_id":"p","date":"2026-01-07","amount":3.99,"iso_currency_code":"USD","pending":true,"name":"pending"},
    {"transaction_id":"f","date":"2026-01-08","amount":5.99,"iso_currency_code":"EUR","name":"foreign"}
    ]}`)
			} else if offset == 3 {
				fmt.Fprint(w, `{"total_transactions":6,"transactions":[
    {"transaction_id":"i","date":"2026-01-08","amount":-250.58,"iso_currency_code":"USD","name":"Employer","personal_finance_category":{"primary":"INCOME"}},
    {"transaction_id":"t","date":"2026-01-08","amount":125,"iso_currency_code":"USD","name":"Card payment","personal_finance_category":{"primary":"LOAN_PAYMENTS","detailed":"LOAN_PAYMENTS_CREDIT_CARD_PAYMENT"}},
    {"transaction_id":"r","date":"2026-01-09","amount":-8,"iso_currency_code":"USD","name":"Refund at shop"}
    ]}`)
			} else {
				t.Errorf("unexpected offset %d", offset)
			}
		case "/item/remove":
			if rejectRemove {
				sendJSON(w, 503, map[string]any{"error_code": "TEMP_ERROR", "error_message": "access-private"})
				return
			}
			fmt.Fprint(w, `{"request_id":"fake"}`)
		default:
			t.Errorf("unknown provider endpoint %s", r.URL.Path)
			w.WriteHeader(404)
		}
	}))
	defer provider.Close()
	s := &plaidService{endpoint: func(env string) string {
		if env != "sandbox" {
			t.Error(env)
		}
		return provider.URL
	}, client: provider.Client(), path: filepath.Join(t.TempDir(), "settings.bin")}
	api := func(method, op, body string, want int) map[string]any {
		t.Helper()
		req := httptest.NewRequest(method, "/api/plaid/"+op, strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		w := httptest.NewRecorder()
		s.ServeHTTP(w, req)
		if w.Code != want {
			t.Fatalf("%s %s got %d %s want %d", method, op, w.Code, w.Body, want)
		}
		raw := w.Body.String()
		for _, secret := range []string{"appsecret", "access-private", "item-private", "public-private", "link-private", "appid"} {
			if strings.Contains(raw, secret) {
				t.Fatal("secret in API response")
			}
		}
		var out map[string]any
		if err := json.Unmarshal(w.Body.Bytes(), &out); err != nil {
			t.Fatal(err)
		}
		return out
	}
	api("GET", "config", "", 200)
	if len(endpoints) != 0 {
		t.Error("unsolicited external request")
	}
	api("POST", "link/start", "{}", 409)
	api("PUT", "config", `{"environment":"https://attacker.test","clientID":"appid","secret":"appsecret"}`, 400)
	api("PUT", "config", `{"environment":"sandbox","clientID":"appid","secret":"appsecret"}`, 200)
	first := api("POST", "link/start", "{}", 200)
	again := api("POST", "link/start", "{}", 200)
	if len(endpoints) != 1 || first["url"] != again["url"] {
		t.Fatal("duplicate Link session created")
	}
	api("DELETE", "config", "", 409)
	api("POST", "link/finish", "{}", 409)
	ready = true
	cfg := api("POST", "link/finish", "{}", 200)
	if cfg["institution"] != "Fictional Bank" || cfg["connected"] != true {
		t.Fatal(cfg)
	}
	// Re-read from disk through a fresh service instance.
	s = &plaidService{endpoint: s.endpoint, client: s.client, path: s.path}
	api("POST", "link/start", "{}", 409)
	api("POST", "transactions", `{"start":"2026-02-01","end":"2026-01-01"}`, 400)
	query := `{"start":"2026-01-01","end":"2026-01-31"}`
	preview := api("POST", "transactions", query, 200)
	if preview["skipped"] != float64(2) {
		t.Fatalf("skips: %+v", preview)
	}
	rows := preview["rows"].([]any)
	if len(rows) != 4 {
		t.Fatal(rows)
	}
	row := rows[0].(map[string]any)
	if row["amountCents"] != float64(1999) || row["kind"] != "expense" || row["category"] != "groceries" || !strings.HasPrefix(row["id"].(string), "plaid-") {
		t.Fatal(row)
	}
	if rows[1].(map[string]any)["kind"] != "income" || rows[1].(map[string]any)["amountCents"] != float64(25058) || rows[1].(map[string]any)["reviewCredit"] != false {
		t.Fatal(rows[1])
	}
	if rows[2].(map[string]any)["transfer"] != true || rows[3].(map[string]any)["reviewCredit"] != true {
		t.Fatal(rows)
	}
	againRows := api("POST", "transactions", query, 200)["rows"].([]any)
	if againRows[0].(map[string]any)["id"] != row["id"] {
		t.Fatal("unstable transaction ID")
	}
	excessive = true
	api("POST", "transactions", query, 400)
	rejectRemove = true
	api("POST", "disconnect", "{}", 502)
	if api("GET", "config", "", 200)["connected"] != true {
		t.Fatal("failed revoke lost access token")
	}
	rejectRemove = false
	api("POST", "disconnect", "{}", 200)
	api("POST", "transactions", query, 409)
	api("DELETE", "config", "", 200)
	if api("GET", "config", "", 200)["configured"] != false {
		t.Fatal("settings still present")
	}
}

func TestPlaidRejectsUntrustedHostedLinks(t *testing.T) {
	for _, raw := range []string{"http://secure.plaid.com/hl/x", "https://secure.plaid.com.evil.test/hl/x", "https://name@secure.plaid.com/hl/x", "https://secure.plaid.com/something"} {
		if safeHostedLink(raw) {
			t.Error(raw)
		}
	}
	if !safeHostedLink("https://secure.plaid.com/hl/ok") {
		t.Fatal("legitimate Hosted Link rejected")
	}
}

func TestPlaidCredentialsNotForwardedOnRedirect(t *testing.T) {
	var leaked bool
	destination := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { leaked = true; _, _ = io.WriteString(w, "{}") }))
	defer destination.Close()
	redirect := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, destination.URL, http.StatusTemporaryRedirect)
	}))
	defer redirect.Close()
	mux := http.NewServeMux()
	registerPlaid(mux, t.TempDir())
	h, _ := mux.Handler(httptest.NewRequest("POST", "/api/plaid/link/start", nil))
	service := h.(*plaidService)
	service.endpoint = func(string) string { return redirect.URL }
	err := service.call(context.Background(), plaidSettings{Secret: "test-only"}, "/link/token/create", map[string]bool{}, new(map[string]any))
	if err == nil || leaked {
		t.Fatal("cross-origin redirect followed")
	}
}

func TestPlaidRequiresInteractiveWindowsSession(t *testing.T) {
	dir := t.TempDir()
	store, err := openLedger(dir)
	if err != nil {
		t.Fatal(err)
	}
	store.data.AgentToken = "fictional-agent"
	store.data.Devices["phone"] = pairedDevice{ID: "phone", TokenDigest: tokenDigest("fictional-phone")}
	mux := http.NewServeMux()
	registerPlaid(mux, dir)
	h := &financeHost{store: store, desktopAddr: "127.0.0.1:47831", session: "fictional-interactive", ai: mux}
	for _, tc := range []struct {
		desktop bool
		token   string
		want    int
	}{
		{true, "", 401}, {true, "fictional-agent", 403}, {false, "fictional-phone", 403}, {true, "fictional-interactive", 200},
	} {
		req := httptest.NewRequest("GET", "/api/plaid/config", nil)
		req.Host = h.desktopAddr
		if !tc.desktop {
			req.TLS = &tls.ConnectionState{}
			req.Host = "127.0.0.1:47832"
			req.RemoteAddr = "127.0.0.1:30000"
			req = req.WithContext(context.WithValue(req.Context(), http.LocalAddrContextKey, &net.TCPAddr{IP: net.ParseIP("127.0.0.1"), Port: 47832}))
		}
		req.Header.Set("Authorization", "Bearer "+tc.token)
		w := httptest.NewRecorder()
		h.handler(tc.desktop).ServeHTTP(w, req)
		if w.Code != tc.want {
			t.Errorf("desktop=%v expected %d got %d: %s", tc.desktop, tc.want, w.Code, w.Body)
		}
	}
}
func TestPlaidTransferCategoryMatchesImportDirection(t *testing.T) {
	for _, direction := range []struct {
		amount float64
		want   string
	}{
		{-150, "income"}, {150, "other"},
	} {
		row := plaidTransaction{Amount: direction.amount}
		row.Category.Primary = "TRANSFER_IN"
		got, transfer := classifyPlaid(row)
		if got != direction.want || !transfer {
			t.Fatalf("transfer %v mapped to %q (flag %v)", direction.amount, got, transfer)
		}
	}
}
