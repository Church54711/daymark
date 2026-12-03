//go:build !windows

package main

import "errors"

func markReleaseDownload(path, source string) error { return nil }
func openVerifiedSetup(path string) error           { return errors.New("Daymark Setup requires Windows") }
