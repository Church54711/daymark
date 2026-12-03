//go:build windows

package main

import (
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"syscall"
	"unsafe"
)

func markReleaseDownload(path, source string) error {
	return os.WriteFile(path+":Zone.Identifier", []byte("[ZoneTransfer]\r\nZoneId=3\r\nHostUrl="+source+"\r\n"), 0600)
}

var (
	openSetupShell = hostShell32.NewProc("ShellExecuteExW")
	setupOLE       = syscall.NewLazyDLL("ole32.dll")
	setupCOMInit   = setupOLE.NewProc("CoInitializeEx")
	setupCOMClose  = setupOLE.NewProc("CoUninitialize")
)

type setupShellInfo struct {
	size, mask      uint32
	window          uintptr
	verb, file      *uint16
	args, directory *uint16
	show            int32
	instance        uintptr
	pidList         uintptr
	class           *uint16
	classKey        uintptr
	hotkey          uint32
	icon, process   uintptr
}

func openVerifiedSetup(path string) error {
	file, err := syscall.UTF16PtrFromString(path)
	if err != nil {
		return err
	}
	verb, _ := syscall.UTF16PtrFromString("open")
	directory, err := syscall.UTF16PtrFromString(filepath.Dir(path))
	if err != nil {
		return err
	}
	// Shell extension activation uses a single-threaded COM apartment.
	// SEE_MASK_NOASYNC waits for shell dispatch before the host exits.
	// Keep Windows' normal zone checks, shell UI, and execution level.
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	result, _, _ := setupCOMInit.Call(0, 2|4) // APARTMENTTHREADED | DISABLE_OLE1DDE
	if int32(result) < 0 {
		return fmt.Errorf("initialize setup shell: HRESULT 0x%08x", uint32(result))
	}
	defer setupCOMClose.Call()
	info := setupShellInfo{mask: 0x100, verb: verb, file: file, directory: directory, show: 1}
	info.size = uint32(unsafe.Sizeof(info))
	ok, _, shellErr := openSetupShell.Call(uintptr(unsafe.Pointer(&info)))
	runtime.KeepAlive(info)
	if ok == 0 {
		return shellErr
	}
	return nil
}
