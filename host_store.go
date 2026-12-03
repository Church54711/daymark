package main

import (
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"
	"unicode/utf8"
)

const maxMoney = int64(100_000_000_000_000)

var validRecordID = regexp.MustCompile(`^[A-Za-z0-9_-]{1,80}$`)
var validStatementMatch = regexp.MustCompile(`^[0-9a-f]{64}$`)

type ledgerEntry struct {
	ID             string `json:"id"`
	Kind           string `json:"kind"`
	Label          string `json:"label"`
	Category       string `json:"category"`
	AmountCents    int64  `json:"amountCents"`
	Date           string `json:"date"`
	Note           string `json:"note,omitempty"`
	StatementMatch string `json:"statementMatch,omitempty"`
	Version        int64  `json:"version"`
}

func (e *ledgerEntry) validate(id string) error {
	if e.StatementMatch != "" && !validStatementMatch.MatchString(e.StatementMatch) {
		return errors.New("The statement match must be a lowercase SHA-256 digest.")
	}
	if e.ID != id || !validRecordID.MatchString(id) {
		return errors.New("The entry ID must match its URL.")
	}
	if e.Kind != "expense" && e.Kind != "income" {
		return errors.New("Choose expense or income.")
	}
	e.Label, e.Category = strings.TrimSpace(e.Label), strings.TrimSpace(e.Category)
	if e.Label == "" || utf8.RuneCountInString(e.Label) > 180 {
		return errors.New("Enter a name up to 180 characters.")
	}
	if e.Category == "" || utf8.RuneCountInString(e.Category) > 80 {
		return errors.New("Enter a category up to 80 characters.")
	}
	if e.AmountCents < 1 || e.AmountCents > maxMoney {
		return errors.New("Enter a positive amount up to one trillion dollars.")
	}
	if utf8.RuneCountInString(e.Note) > 2000 {
		return errors.New("Keep the note under 2,001 characters.")
	}
	day, err := time.Parse("2006-01-02", e.Date)
	if err != nil || day.Year() < 1 {
		return errors.New("Enter a valid calendar date as YYYY-MM-DD.")
	}
	return nil
}

type savingsPlan struct {
	MonthlyLimits       map[string]int64    `json:"monthlyLimits"`
	RecurringEntries    []recurringTemplate `json:"recurringEntries"`
	SavingsStartDate    string              `json:"savingsStartDate,omitempty"`
	StartingCents       int64               `json:"startingCents"`
	MonthlyIncomeCents  int64               `json:"monthlyIncomeCents"`
	MonthlyExpenseCents int64               `json:"monthlyExpenseCents"`
	CutCents            int64               `json:"cutCents"`
	CutFrequency        string              `json:"cutFrequency"`
	RetirementCents     int64               `json:"retirementCents"`
	ContributionCents   int64               `json:"contributionCents"`
	MatchCents          int64               `json:"matchCents"`
	AnnualRate          float64             `json:"annualRate"`
	Years               int                 `json:"years"`
	AccountType         string              `json:"accountType"`
}

func (p *savingsPlan) validate() error {
	if len(p.MonthlyLimits) > 200 {
		return errors.New("Use at most 200 monthly category targets.")
	}
	for key, amount := range p.MonthlyLimits {
		if key == "" || strings.TrimSpace(key) != key || utf8.RuneCountInString(key) > 80 || key == "income" || key == "__proto__" || key == "prototype" || key == "constructor" {
			return errors.New("Choose a valid spending category for each monthly target.")
		}
		if amount < 1 || amount > maxMoney {
			return errors.New("Monthly targets must be between one cent and one trillion dollars.")
		}
	}
	if !validRecurringTemplates(p.RecurringEntries) {
		return errors.New("Check the monthly entry templates and their scheduled dates.")
	}
	if p.MonthlyLimits == nil {
		p.MonthlyLimits = map[string]int64{}
	}
	if p.RecurringEntries == nil {
		p.RecurringEntries = []recurringTemplate{}
	}
	if p.SavingsStartDate != "" {
		d, err := time.Parse("2006-01-02", p.SavingsStartDate)
		if err != nil || d.Year() < 1 {
			return errors.New("Enter a valid savings start date.")
		}
	}
	if p.AccountType == "" {
		p.AccountType = "401k"
	}
	if p.AccountType != "401k" && p.AccountType != "roth" {
		return errors.New("Choose a 401(k) or Roth IRA.")
	}
	for _, n := range []int64{p.MonthlyIncomeCents, p.MonthlyExpenseCents, p.CutCents, p.RetirementCents, p.ContributionCents, p.MatchCents} {
		if n < 0 || n > maxMoney {
			return errors.New("Plan amounts must be between zero and one trillion dollars.")
		}
	}
	if p.StartingCents < -maxMoney || p.StartingCents > maxMoney {
		return errors.New("The starting balance exceeds the supported range.")
	}
	if p.CutFrequency != "week" && p.CutFrequency != "month" {
		return errors.New("Choose a weekly or monthly frequency.")
	}
	if p.Years < 1 || p.Years > 100 || math.IsNaN(p.AnnualRate) || p.AnnualRate < -99 || p.AnnualRate > 100 {
		return errors.New("Choose 1 to 100 years and an annual return between -99% and 100%.")
	}
	return nil
}

type entryRecord struct {
	Entry              *ledgerEntry `json:"entry,omitempty"`
	Version            int64        `json:"version"`
	MutationID         string       `json:"mutationId,omitempty"`
	UndoDeletion       bool         `json:"undoDeletion,omitempty"`
	DeletedImportMatch string       `json:"deletedImportMatch,omitempty"`
}

type pairedDevice struct {
	ID          string    `json:"id"`
	Name        string    `json:"name"`
	PairedAt    time.Time `json:"pairedAt"`
	TokenDigest string    `json:"tokenDigest"`
}

type ledgerFile struct {
	SyncEnabled    bool                    `json:"syncEnabled,omitempty"`
	Schema         int                     `json:"schema"`
	HostID         string                  `json:"hostId"`
	Entries        map[string]entryRecord  `json:"entries"`
	Plan           savingsPlan             `json:"plan"`
	PlanVersion    int64                   `json:"planVersion"`
	PlanMutationID string                  `json:"planMutationId,omitempty"`
	Devices        map[string]pairedDevice `json:"devices"`
	AgentToken     string                  `json:"agentToken,omitempty"`
	AgentScope     string                  `json:"agentScope,omitempty"`
}

type ledgerStore struct {
	mu   sync.Mutex
	path string
	data ledgerFile
	// Exact previous committed bytes, already protected by Windows DPAPI.
	committed []byte
}

func randomToken() string {
	var b [32]byte
	if _, err := rand.Read(b[:]); err != nil {
		panic(err)
	}
	return base64.RawURLEncoding.EncodeToString(b[:])
}

func tokenDigest(s string) string { sum := sha256.Sum256([]byte(s)); return hex.EncodeToString(sum[:]) }
func tokenEqual(s, t string) bool {
	return s != "" && t != "" && subtle.ConstantTimeCompare([]byte(s), []byte(t)) == 1
}

func openLedger(dir string) (*ledgerStore, error) {
	if err := os.MkdirAll(dir, 0700); err != nil {
		return nil, err
	}
	st := &ledgerStore{path: filepath.Join(dir, "ledger.v1")}
	b, err := os.ReadFile(st.path)
	if errors.Is(err, os.ErrNotExist) {
		if _, backupErr := os.Stat(st.path + ".previous"); backupErr == nil {
			return nil, fmt.Errorf("%w: the primary ledger is missing", errDamagedLedger)
		} else if !errors.Is(backupErr, os.ErrNotExist) {
			return nil, backupErr
		}
		d := ledgerFile{Schema: 1, HostID: randomToken(), Entries: make(map[string]entryRecord), Devices: make(map[string]pairedDevice), Plan: savingsPlan{Years: 20, AnnualRate: 5, CutFrequency: "week", AccountType: "401k", MonthlyLimits: map[string]int64{}, RecurringEntries: []recurringTemplate{}}}
		if err = st.save(d); err != nil {
			return nil, err
		}
		return st, nil
	}
	if err != nil {
		return nil, err
	}
	if st.data, err = decodeLedger(b); err != nil {
		return nil, err
	}
	st.committed = b
	return st, nil
}

// Store the new snapshot before publishing it to concurrent readers. Callers
// hold mu and clone only maps they change, leaving the old snapshot intact on error.
func (st *ledgerStore) save(d ledgerFile) error {
	b, err := json.Marshal(d)
	if err != nil {
		return err
	}
	b, err = protectPrivate(b)
	if err != nil {
		return err
	}
	if len(st.committed) > 0 {
		if err = writePrivateAtomic(st.path+".previous", st.committed); err != nil {
			return fmt.Errorf("could not protect the previous ledger save: %w", err)
		}
	}
	if err = writePrivateAtomic(st.path, b); err != nil {
		return err
	}
	st.data = d
	st.committed = b
	return nil
}

func writePrivateAtomic(path string, b []byte) error {
	tmp, err := os.CreateTemp(filepath.Dir(path), ".pending-*")
	if err != nil {
		return err
	}
	defer os.Remove(tmp.Name())
	if _, err = tmp.Write(b); err == nil {
		err = tmp.Sync()
	}
	closeErr := tmp.Close()
	if err != nil {
		return err
	}
	if closeErr != nil {
		return closeErr
	}
	return replacePrivateFile(tmp.Name(), path)
}
