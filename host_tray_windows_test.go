//go:build windows

package main

import (
	"os"
	"strings"
	"syscall"
	"testing"
	"time"
	"unsafe"
)

func TestWindowsNotificationIcon(t *testing.T) {
	if os.Getenv("DAYMARK_TEST_TRAY") != "1" {
		t.Skip("requires an interactive Windows notification area")
	}
	opened := make(chan struct{}, 1)
	stop, err := startHostTray(func() { opened <- struct{}{} }, func() {})
	if err != nil {
		t.Fatal(err)
	}
	defer stop()
	var window uintptr
	search := syscall.NewCallback(func(hwnd, param uintptr) uintptr {
		var pid uint32
		hostUser32.NewProc("GetWindowThreadProcessId").Call(hwnd, uintptr(unsafe.Pointer(&pid)))
		if int(pid) == os.Getpid() {
			var cls [192]uint16
			hostUser32.NewProc("GetClassNameW").Call(hwnd, uintptr(unsafe.Pointer(&cls[0])), uintptr(len(cls)))
			if strings.HasPrefix(syscall.UTF16ToString(cls[:]), "DaymarkTray_") {
				window = hwnd
				return 0
			}
		}
		return 1
	})
	hostUser32.NewProc("EnumWindows").Call(search, 0)
	if window == 0 {
		t.Fatal("Daymark's notification window was not registered")
	}
	hostUser32.NewProc("PostMessageW").Call(window, 0x8001, 1, 0x202)
	select {
	case <-opened:
	case <-time.After(time.Second * 3):
		t.Fatal("Open Daymark did not run")
	}
	stop()
}
