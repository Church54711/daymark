package main

import (
	"bytes"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func TestRecoveryRequiresConsentAndDropsPreviousGrants(t *testing.T) {
	dir := t.TempDir()
	st, err := openLedger(dir)
	if err != nil {
		t.Fatal(err)
	}
	_, oldPin, err := hostCertificate(dir)
	if err != nil {
		t.Fatal(err)
	}
	first := st.data
	first.SyncEnabled = true
	first.AgentToken = randomToken()
	first.Devices["retired"] = pairedDevice{ID: "retired", TokenDigest: tokenDigest("old-phone")}
	first.Entries["groceries"] = entryRecord{Entry: &ledgerEntry{ID: "groceries", Kind: "expense", Label: "Recovery test groceries", Category: "groceries", Date: "2026-01-15", AmountCents: 1234, Version: 1}, Version: 1}
	if err = st.save(first); err != nil {
		t.Fatal(err)
	}
	second := first
	second.AgentToken = ""
	second.PlanVersion = 1
	second.Plan.Years = 30
	if err = st.save(second); err != nil {
		t.Fatal(err)
	}
	if restored, err := openOrRecoverLedger(dir, true, nil); err == nil || restored != nil {
		t.Fatal("explicit flag rolled back a healthy ledger")
	}
	backup, err := os.ReadFile(st.path + ".previous")
	if err != nil {
		t.Fatal(err)
	}
	if runtime.GOOS == "windows" && (bytes.Contains(backup, []byte(first.AgentToken)) || bytes.Contains(backup, []byte("Recovery test groceries"))) {
		t.Fatal("recovery copy contains plaintext private information")
	}
	damaged := []byte("simulated unreadable ledger")
	if err = os.WriteFile(st.path, damaged, 0600); err != nil {
		t.Fatal(err)
	}
	if _, err = openOrRecoverLedger(dir, false, func(msg string) bool { return false }); !errors.Is(err, errRecoveryDeclined) {
		t.Fatal("declining recovery must preserve damaged files")
	}
	b, err := os.ReadFile(st.path)
	if err != nil || !bytes.Equal(b, damaged) {
		t.Fatal("disk changed without consent")
	}
	accept := func(msg string) bool { return strings.Contains(msg, "1 entries") || strings.Contains(msg, "1 entry") }
	recovered, err := openOrRecoverLedger(dir, false, accept)
	if err != nil {
		t.Fatal(err)
	}
	d := recovered.data
	if d.HostID == first.HostID || d.AgentToken != "" || d.SyncEnabled || len(d.Devices) != 0 || d.PlanVersion != 0 || d.Entries["groceries"].Entry.AmountCents != 1234 {
		t.Fatal("restored the wrong revision or revived an obsolete grant")
	}
	_, newPin, err := hostCertificate(dir)
	if err != nil || newPin == oldPin {
		t.Fatal("phone caches would be reused after recovery")
	}
	copies, _ := filepath.Glob(st.path + ".damaged-*")
	if len(copies) != 1 {
		t.Fatal("missing preserved damaged file")
	}
	b, err = os.ReadFile(copies[0])
	if err != nil || !bytes.Equal(b, damaged) {
		t.Fatal("preserved damaged file changed")
	}
	if reopened, err := openLedger(dir); err != nil || reopened.data.HostID != d.HostID {
		t.Fatal("recovery was not durable")
	}
}

func TestRecoveryRefusesNewerLedgerFormat(t *testing.T) {
	dir := t.TempDir()
	st, err := openLedger(dir)
	if err != nil {
		t.Fatal(err)
	}
	if err = st.save(st.data); err != nil {
		t.Fatal(err)
	}
	newer, err := protectPrivate([]byte(`{"schema":2}`))
	if err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(st.path, newer, 0600); err != nil {
		t.Fatal(err)
	}
	if _, err = openOrRecoverLedger(dir, true, nil); err == nil || !strings.Contains(err.Error(), "newer version") {
		t.Fatal("explicit recovery downgraded an unsupported format")
	}
}
