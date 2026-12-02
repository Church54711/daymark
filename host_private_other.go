//go:build !windows

package main

import (
	"errors"
	"os"
	"syscall"
)

func startHostTray(open, quit func()) (func(), error) {
	return nil, errors.New("Windows system tray unavailable")
}
func showHostError(err error)           {}
func confirmLedgerRecovery(string) bool { return false }

func protectPrivate(b []byte) ([]byte, error)   { return b, nil }
func unprotectPrivate(b []byte) ([]byte, error) { return b, nil }
func replacePrivateFile(src, dst string) error  { return os.Rename(src, dst) }
func acquireHostLock(f *os.File) error {
	return syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB)
}
