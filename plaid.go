package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

type plaidSettings struct {
	Environment, ClientID, Secret, UserID string
	AccessToken, ItemID, Institution      string
	LinkToken, LinkURL                    string
	Expires                               time.Time
}
type plaidService struct {
	path     string
	client   *http.Client
	endpoint func(string) string
	mu       sync.Mutex
}

func registerPlaid(mux *http.ServeMux, dataDir string) {
	s := &plaidService{path: filepath.Join(dataDir, "plaid-settings.bin"),
		client: &http.Client{Timeout: 20 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }},
		endpoint: func(env string) string {
			if env == "production" {
				return "https://production.plaid.com"
			}
			return "https://sandbox.plaid.com"
		}}
	mux.Handle("/api/plaid/", s)
}
func (s *plaidService) load() (plaidSettings, error) {
	cfg := plaidSettings{Environment: "sandbox"}
	err := aiReadPrivate(s.path, &cfg)
	if errors.Is(err, os.ErrNotExist) {
		err = nil
	}
	return cfg, err
}
func plaidPublic(cfg plaidSettings) map[string]any {
	return map[string]any{"configured": cfg.Secret != "" && cfg.ClientID != "", "environment": cfg.Environment, "connected": cfg.AccessToken != "", "institution": cfg.Institution, "linkPending": cfg.LinkToken != ""}
}
func (s *plaidService) store(w http.ResponseWriter, cfg plaidSettings) bool {
	if err := aiWritePrivate(s.path, cfg); err != nil {
		hostError(w, 500, "Windows could not protect and save the bank connection.")
		return false
	}
	return true
}

type plaidFailure struct{ code string }

func (e plaidFailure) Error() string {
	switch e.code {
	case "PRODUCT_NOT_READY":
		return "Plaid is still preparing transactions. Try again in a few minutes."
	case "ITEM_LOGIN_REQUIRED", "ITEM_LOCKED", "USER_PERMISSION_REVOKED":
		return "The bank requires a new sign-in. Disconnect this institution and link it again."
	case "INVALID_API_KEYS", "INVALID_CREDENTIALS", "UNAUTHORIZED_ENVIRONMENT", "INVALID_PRODUCT":
		return "Check your Plaid keys, environment, and Transactions access."
	case "INVALID_LINK_TOKEN", "INVALID_PUBLIC_TOKEN":
		return "This Plaid sign-in session expired. Start a new connection."
	default:
		return "Plaid could not complete the request. Check your connection or try again later."
	}
}
func (s *plaidService) call(ctx context.Context, cfg plaidSettings, path string, in, out any) error {
	data, err := json.Marshal(in)
	if err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, "POST", s.endpoint(cfg.Environment)+path, bytes.NewReader(data))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("PLAID-CLIENT-ID", cfg.ClientID)
	req.Header.Set("PLAID-SECRET", cfg.Secret)
	req.Header.Set("Plaid-Version", "2020-09-14")
	resp, err := s.client.Do(req)
	if err != nil {
		return plaidFailure{}
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(io.LimitReader(resp.Body, (12<<20)+1))
	if err != nil || len(body) > 12<<20 {
		return errors.New("Plaid sent an unreadable response. Try a shorter date range.")
	}
	if resp.StatusCode/100 != 2 {
		var p struct {
			Code string `json:"error_code"`
		}
		_ = json.Unmarshal(body, &p)
		return plaidFailure{p.Code}
	}
	if err = json.Unmarshal(body, out); err != nil {
		return errors.New("Plaid returned an incomplete response. Please try again.")
	}
	return nil
}
func (s *plaidService) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	s.mu.Lock()
	defer s.mu.Unlock()
	cfg, err := s.load()
	if err != nil {
		hostError(w, 500, "Could not unlock bank settings for this Windows account.")
		return
	}
	op := strings.TrimPrefix(r.URL.Path, "/api/plaid/")
	if op == "config" {
		switch r.Method {
		case "GET":
			sendJSON(w, 200, plaidPublic(cfg))
			return
		case "PUT":
			var in struct{ Environment, ClientID, Secret string }
			if !readHostJSON(w, r, &in) {
				return
			}
			in.ClientID = strings.TrimSpace(in.ClientID)
			in.Secret = strings.TrimSpace(in.Secret)
			if (in.Environment != "sandbox" && in.Environment != "production") || in.ClientID == "" || in.Secret == "" || len(in.ClientID) > 256 || len(in.Secret) > 512 || strings.ContainsAny(in.ClientID+in.Secret, "\r\n") {
				hostError(w, 400, "Choose an environment and enter both Plaid app credentials.")
				return
			}
			if (cfg.AccessToken != "" || cfg.LinkToken != "") && (in.Environment != cfg.Environment || in.ClientID != cfg.ClientID) {
				hostError(w, 409, "Use your existing Plaid client ID and environment to update its secret.")
				return
			}
			cfg.Environment, cfg.ClientID, cfg.Secret = in.Environment, in.ClientID, in.Secret
			if cfg.UserID == "" {
				cfg.UserID = randomToken()
			}
			if s.store(w, cfg) {
				sendJSON(w, 200, plaidPublic(cfg))
			}
			return
		case "DELETE":
			if cfg.AccessToken != "" || cfg.LinkToken != "" {
				hostError(w, 409, "Disconnect the institution or cancel sign-in before removing these keys.")
				return
			}
			if s.store(w, plaidSettings{Environment: "sandbox"}) {
				sendJSON(w, 200, plaidPublic(plaidSettings{Environment: "sandbox"}))
			}
			return
		default:
			hostError(w, 405, "Unsupported settings operation.")
			return
		}
	}
	if r.Method != "POST" {
		hostError(w, 405, "Use POST for this action.")
		return
	}
	if cfg.Secret == "" || cfg.ClientID == "" {
		hostError(w, 409, "Set up Plaid app credentials on Windows first.")
		return
	}
	switch op {
	case "link/start":
		s.start(w, r, cfg)
	case "link/finish":
		s.finish(w, r, cfg)
	case "link/cancel":
		cfg.LinkToken, cfg.LinkURL = "", ""
		cfg.Expires = time.Time{}
		if s.store(w, cfg) {
			sendJSON(w, 200, plaidPublic(cfg))
		}
	case "transactions":
		s.transactions(w, r, cfg)
	case "disconnect":
		if cfg.AccessToken != "" {
			var reply map[string]any
			err := s.call(r.Context(), cfg, "/item/remove", map[string]string{"access_token": cfg.AccessToken}, &reply)
			// A repeated request after a lost acknowledgement can find the Item already removed.
			var fail plaidFailure
			if err != nil && !(errors.As(err, &fail) && fail.code == "ITEM_NOT_FOUND") {
				hostError(w, 502, err.Error())
				return
			}
		}
		cfg.AccessToken, cfg.ItemID, cfg.Institution, cfg.LinkToken, cfg.LinkURL = "", "", "", "", ""
		if s.store(w, cfg) {
			sendJSON(w, 200, plaidPublic(cfg))
		}
	default:
		hostError(w, 404, "Unknown bank connection operation.")
	}
}
func safeHostedLink(raw string) bool {
	u, err := url.Parse(raw)
	return err == nil && u.Scheme == "https" && u.Host == "secure.plaid.com" && u.User == nil && strings.HasPrefix(u.Path, "/hl/")
}
func (s *plaidService) start(w http.ResponseWriter, r *http.Request, cfg plaidSettings) {
	if cfg.AccessToken != "" {
		hostError(w, 409, "An institution is already connected.")
		return
	}
	if cfg.LinkToken != "" {
		if time.Now().Before(cfg.Expires) && safeHostedLink(cfg.LinkURL) {
			sendJSON(w, 200, map[string]string{"url": cfg.LinkURL})
			return
		}
		hostError(w, 409, "Check the result of the previous sign-in or cancel it before starting another.")
		return
	}
	input := map[string]any{"user": map[string]string{"client_user_id": cfg.UserID}, "client_name": "Daymark", "products": []string{"transactions"}, "country_codes": []string{"US"}, "language": "en", "transactions": map[string]int{"days_requested": 365}, "hosted_link": map[string]any{}}
	var created struct {
		Link    string    `json:"link_token"`
		URL     string    `json:"hosted_link_url"`
		Expires time.Time `json:"expiration"`
	}
	if err := s.call(r.Context(), cfg, "/link/token/create", input, &created); err != nil {
		hostError(w, 502, err.Error())
		return
	}
	if created.Link == "" || !safeHostedLink(created.URL) || !created.Expires.After(time.Now()) {
		hostError(w, 502, "Plaid did not provide a valid sign-in link.")
		return
	}
	cfg.LinkToken, cfg.LinkURL, cfg.Expires = created.Link, created.URL, created.Expires
	if s.store(w, cfg) {
		sendJSON(w, 200, map[string]string{"url": created.URL})
	}
}

type plaidLinkItem struct {
	Token       string `json:"public_token"`
	Institution struct {
		Name string `json:"name"`
	} `json:"institution"`
}

func (s *plaidService) finish(w http.ResponseWriter, r *http.Request, cfg plaidSettings) {
	if cfg.AccessToken != "" {
		sendJSON(w, 200, plaidPublic(cfg))
		return
	}
	if cfg.LinkToken == "" {
		hostError(w, 409, "Start the Plaid sign-in first.")
		return
	}
	var link struct {
		Sessions []struct {
			Results struct {
				Items []plaidLinkItem `json:"item_add_results"`
			} `json:"results"`
			Success struct {
				Token    string `json:"public_token"`
				Metadata struct {
					Institution struct {
						Name string `json:"name"`
					} `json:"institution"`
				} `json:"metadata"`
			} `json:"on_success"`
		} `json:"link_sessions"`
	}
	if err := s.call(r.Context(), cfg, "/link/token/get", map[string]string{"link_token": cfg.LinkToken}, &link); err != nil {
		hostError(w, 502, err.Error())
		return
	}
	var token, institution string
	for _, session := range link.Sessions {
		for _, item := range session.Results.Items {
			if item.Token != "" {
				token, institution = item.Token, item.Institution.Name
				break
			}
		}
		if token == "" {
			token, institution = session.Success.Token, session.Success.Metadata.Institution.Name
		}
		if token != "" {
			break
		}
	}
	if token == "" {
		hostError(w, 409, "Finish signing in with Plaid, then check again. If the session has ended, start a new sign-in.")
		return
	}
	var item struct {
		Access string `json:"access_token"`
		ID     string `json:"item_id"`
	}
	if err := s.call(r.Context(), cfg, "/item/public_token/exchange", map[string]string{"public_token": token}, &item); err != nil {
		hostError(w, 502, err.Error())
		return
	}
	if item.Access == "" || item.ID == "" {
		hostError(w, 502, "Plaid did not confirm the connected institution.")
		return
	}
	cfg.AccessToken, cfg.ItemID, cfg.Institution = item.Access, item.ID, institution
	cfg.LinkToken, cfg.LinkURL = "", ""
	cfg.Expires = time.Time{}
	if cfg.Institution == "" {
		cfg.Institution = "Your institution"
	}
	if s.store(w, cfg) {
		sendJSON(w, 200, plaidPublic(cfg))
		return
	}
	// Revoke a newly-created item if its token could not be durably stored.
	var removed map[string]any
	_ = s.call(context.Background(), cfg, "/item/remove", map[string]string{"access_token": item.Access}, &removed)
}

type plaidTransaction struct {
	ID       string                             `json:"transaction_id"`
	Amount   float64                            `json:"amount"`
	Currency string                             `json:"iso_currency_code"`
	Pending  bool                               `json:"pending"`
	Date     string                             `json:"date"`
	Name     string                             `json:"name"`
	Merchant string                             `json:"merchant_name"`
	Category struct{ Primary, Detailed string } `json:"personal_finance_category"`
}
type plaidRow struct {
	ledgerEntry
	Transfer     bool `json:"transfer"`
	ReviewCredit bool `json:"reviewCredit"`
}

func classifyPlaid(t plaidTransaction) (string, bool) {
	p, d := t.Category.Primary, t.Category.Detailed
	transfer := strings.HasPrefix(p, "TRANSFER_") || strings.Contains(d, "CREDIT_CARD_PAYMENT")
	if t.Amount < 0 {
		return "income", transfer
	}
	if transfer {
		return "other", true
	}
	if strings.Contains(d, "COFFEE") || strings.Contains(d, "TEA_SHOP") {
		return "coffee", false
	}
	if strings.Contains(d, "GROCER") {
		return "groceries", false
	}
	switch p {
	case "FOOD_AND_DRINK":
		return "dining", false
	case "TRANSPORTATION", "GAS_STATIONS":
		return "transport", false
	case "RENT_AND_UTILITIES":
		if strings.Contains(d, "RENT_AND_UTILITIES_RENT") {
			return "housing", false
		}
		return "bills", false
	case "MEDICAL", "PERSONAL_CARE":
		return "health", false
	case "ENTERTAINMENT":
		return "fun", false
	case "GENERAL_MERCHANDISE":
		return "shopping", false
	case "TRAVEL":
		return "travel", false
	}
	return "other", false
}
func (s *plaidService) transactions(w http.ResponseWriter, r *http.Request, cfg plaidSettings) {
	if cfg.AccessToken == "" {
		hostError(w, 409, "Connect an institution first.")
		return
	}
	var in struct{ Start, End string }
	if !readHostJSON(w, r, &in) {
		return
	}
	start, e1 := time.Parse("2006-01-02", in.Start)
	end, e2 := time.Parse("2006-01-02", in.End)
	if e1 != nil || e2 != nil || start.Year() < 1 || end.Before(start) || end.Sub(start) > 365*24*time.Hour {
		hostError(w, 400, "Choose a valid date range of up to one year.")
		return
	}
	const capRows = 5000
	rows := make([]plaidRow, 0)
	seen := map[string]bool{}
	skipped := 0
	var total int
	for offset := 0; offset < capRows; {
		var result struct {
			Rows  []plaidTransaction `json:"transactions"`
			Total int                `json:"total_transactions"`
		}
		in := map[string]any{"access_token": cfg.AccessToken, "start_date": in.Start, "end_date": in.End, "options": map[string]int{"count": 500, "offset": offset}}
		if err := s.call(r.Context(), cfg, "/transactions/get", in, &result); err != nil {
			hostError(w, 502, err.Error())
			return
		}
		total = result.Total
		if total > capRows {
			hostError(w, 400, "This range has more than 5,000 transactions. Choose a shorter period.")
			return
		}
		if len(result.Rows) > 500 || (offset+len(result.Rows) < total && len(result.Rows) == 0) {
			hostError(w, 502, "Plaid returned an incomplete page. Try again.")
			return
		}
		for _, t := range result.Rows {
			if t.Pending || t.Currency != "USD" || t.ID == "" || t.Date < start.Format("2006-01-02") || t.Date > end.Format("2006-01-02") {
				skipped++
				continue
			}
			digest := sha256.Sum256([]byte(cfg.Environment + "\x00" + t.ID))
			id := fmt.Sprintf("plaid-%x", digest)
			if seen[id] {
				continue
			}
			seen[id] = true
			cat, transfer := classifyPlaid(t)
			label := strings.TrimSpace(t.Merchant)
			if label == "" {
				label = strings.TrimSpace(t.Name)
			}
			labelRunes := []rune(label)
			if len(labelRunes) > 180 {
				label = string(labelRunes[:180])
			}
			kind := "expense"
			if t.Amount < 0 {
				kind = "income"
			}
			e := ledgerEntry{ID: id, Label: label, Category: cat, Kind: kind, AmountCents: int64(math.Round(math.Abs(t.Amount) * 100)), Date: t.Date}
			if e.validate(id) != nil {
				skipped++
				continue
			}
			reviewCredit := t.Amount < 0 && !transfer && t.Category.Primary != "INCOME"
			rows = append(rows, plaidRow{ledgerEntry: e, Transfer: transfer, ReviewCredit: reviewCredit})
		}
		offset += len(result.Rows)
		if offset >= total {
			break
		}
	}
	sendJSON(w, 200, map[string]any{"rows": rows, "skipped": skipped})
}
