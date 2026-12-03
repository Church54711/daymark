package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"time"
)

var errDamagedLedger = errors.New("could not open the current ledger")
var errRecoveryDeclined = errors.New("ledger recovery declined")

func decodeLedger(encrypted []byte) (ledgerFile, error) {
	var d ledgerFile
	b, err := unprotectPrivate(encrypted)
	if err != nil {
		return d, fmt.Errorf("%w: Windows could not unlock the ledger: %v", errDamagedLedger, err)
	}
	if err = json.Unmarshal(b, &d); err != nil {
		return d, fmt.Errorf("%w: invalid ledger data: %v", errDamagedLedger, err)
	}
	if d.Schema > 1 {
		return d, errors.New("this ledger requires a newer version of Daymark")
	}
	if d.Schema != 1 || d.HostID == "" || d.Entries == nil || d.Devices == nil || d.PlanVersion < 0 {
		return d, fmt.Errorf("%w: invalid ledger format", errDamagedLedger)
	}
	if err = d.Plan.validate(); err != nil {
		return d, fmt.Errorf("%w: invalid saved plan: %v", errDamagedLedger, err)
	}
	for id, rec := range d.Entries {
		if !validRecordID.MatchString(id) || rec.Version <= 0 || (rec.Entry != nil && (rec.Entry.Version != rec.Version || rec.Entry.validate(id) != nil)) {
			return d, fmt.Errorf("%w: invalid saved entry", errDamagedLedger)
		}
		if rec.DeletedImportMatch != "" && (rec.Entry != nil || rec.UndoDeletion || !validStatementMatch.MatchString(rec.DeletedImportMatch)) {
			return d, fmt.Errorf("%w: invalid deleted statement digest", errDamagedLedger)
		}
	}
	return d, nil
}

type previousLedger struct {
	data ledgerFile
	when time.Time
}

func inspectPreviousLedger(dir string) (previousLedger, error) {
	name := filepath.Join(dir, "ledger.v1.previous")
	f, err := os.ReadFile(name)
	if err != nil {
		return previousLedger{}, err
	}
	d, err := decodeLedger(f)
	if err != nil {
		return previousLedger{}, err
	}
	stat, err := os.Stat(name)
	if err != nil {
		return previousLedger{}, err
	}
	return previousLedger{d, stat.ModTime()}, nil
}

func openOrRecoverLedger(dir string, explicit bool, ask func(string) bool) (*ledgerStore, error) {
	if explicit {
		if _, err := os.Stat(filepath.Join(dir, "ledger.v1.previous")); err != nil {
			return nil, fmt.Errorf("no readable previous save: %w", err)
		}
	}
	st, err := openLedger(dir)
	if err == nil {
		if explicit {
			return nil, errors.New("the current ledger is healthy; recovery is unnecessary")
		}
		return st, nil
	}
	if !errors.Is(err, errDamagedLedger) {
		return nil, err
	}
	previous, backupErr := inspectPreviousLedger(dir)
	if backupErr != nil {
		return nil, fmt.Errorf("%w. No usable previous save was found in %s", err, dir)
	}
	count := 0
	for _, rec := range previous.data.Entries {
		if rec.Entry != nil {
			count++
		}
	}
	noun := "entries"
	if count == 1 {
		noun = "entry"
	}
	prompt := fmt.Sprintf("Daymark could not open the current ledger. Restore the previous local save?\n\nRecovery copy updated %s · %d %s\n\nRecent changes may be missing. Daymark will keep the damaged file, switch off phone sync, and disconnect paired phones and agents.", previous.when.Format("January 2, 2006 at 3:04 PM"), count, noun)
	if !explicit {
		if ask == nil {
			return nil, fmt.Errorf("%w. To restore the previous local save, reopen the Windows app and choose Yes, or run Daymark.exe -recover-ledger with the same data directory", err)
		}
		if !ask(prompt) {
			return nil, errRecoveryDeclined
		}
	}
	path := filepath.Join(dir, "ledger.v1")
	current, readErr := os.ReadFile(path)
	if readErr != nil && !errors.Is(readErr, os.ErrNotExist) {
		return nil, readErr
	}
	if readErr == nil {
		damaged := path + ".damaged-" + time.Now().UTC().Format("20060102T150405.000000000Z")
		if err = writePrivateAtomic(damaged, current); err != nil {
			return nil, fmt.Errorf("could not preserve the damaged file: %w", err)
		}
	}
	d := previous.data
	// Recovery must never revive a revoked token or replay a cache of pending
	// edits against an older ledger revision. Start a fresh authorization epoch.
	d.AgentToken = ""
	d.AgentScope = ""
	d.Devices = map[string]pairedDevice{}
	d.SyncEnabled = false
	d.HostID = randomToken()
	// Android keys its offline cache by certificate pin. Rotate that identity
	// as well so a newly paired phone opens the recovered ledger separately.
	identity := filepath.Join(dir, "sync-identity.v1")
	if err = os.Rename(identity, identity+".before-recovery-"+randomToken()); err != nil && !errors.Is(err, os.ErrNotExist) {
		return nil, fmt.Errorf("could not rotate the phone sync identity: %w", err)
	}
	if err = os.Remove(mcpGrantPath(dir)); err != nil && !errors.Is(err, os.ErrNotExist) {
		return nil, fmt.Errorf("could not disconnect the previous agent grant: %w", err)
	}
	st = &ledgerStore{path: path}
	if err = st.save(d); err != nil {
		return nil, err
	}
	return st, nil
}
