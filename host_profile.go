package main

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

// Keep explicit host paths independent of default profile discovery.
// Connections uses the selected absolute path in its stdio configuration.
func resolveProfileDir(explicit string) (string, error) {
	if explicit != "" {
		return filepath.Abs(explicit)
	}
	base := os.Getenv("LOCALAPPDATA")
	if base == "" {
		var err error
		base, err = os.UserConfigDir()
		if err != nil {
			return "", fmt.Errorf("cannot locate your Windows user profile: %w", err)
		}
	}
	if !filepath.IsAbs(base) {
		return "", fmt.Errorf("the user data folder must be an absolute path: %q", base)
	}
	legacy := filepath.Join(base, "TinaBudget")
	current := filepath.Join(base, "Daymark")
	old, err := inspectProfileDir(legacy)
	if err != nil {
		return "", err
	}
	if old.ledger {
		return legacy, nil
	}
	now, err := inspectProfileDir(current)
	if err != nil {
		return "", err
	}
	if now.ledger {
		return current, nil
	}
	// A partial legacy profile may still hold the protected identity, keys or
	// Edge's offline records. Leave those at their established location.
	if old.occupied {
		return legacy, nil
	}
	return current, nil
}

type profileContents struct{ occupied, ledger bool }

func inspectProfileDir(path string) (profileContents, error) {
	// Lstat distinguishes an absent directory from an existing broken link.
	if _, err := os.Lstat(path); err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return profileContents{}, nil
		}
		return profileContents{}, fmt.Errorf("cannot inspect profile %q: %w", path, err)
	}
	entries, err := os.ReadDir(path)
	if err != nil {
		return profileContents{}, fmt.Errorf("cannot read profile directory %q: %w", path, err)
	}
	state := profileContents{occupied: len(entries) > 0}
	for _, entry := range entries {
		if strings.EqualFold(entry.Name(), "ledger.v1") || strings.EqualFold(entry.Name(), "ledger.v1.previous") {
			state.ledger = true
			break
		}
	}
	return state, nil
}
