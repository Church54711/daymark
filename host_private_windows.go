//go:build windows

package main

import (
	"os"
	"runtime"
	"syscall"
	"unsafe"
)

var dpapiDLL = syscall.NewLazyDLL("crypt32.dll")
var encryptData = dpapiDLL.NewProc("CryptProtectData")
var decryptData = dpapiDLL.NewProc("CryptUnprotectData")
var kernelDLL = syscall.NewLazyDLL("kernel32.dll")
var releaseLocal = kernelDLL.NewProc("LocalFree")
var moveFileEx = kernelDLL.NewProc("MoveFileExW")
var lockHostFile = kernelDLL.NewProc("LockFileEx")

type privateBlob struct {
	size uint32
	data *byte
}

func winCrypt(proc *syscall.LazyProc, b []byte) ([]byte, error) {
	var in, out privateBlob
	if len(b) > 0 {
		in = privateBlob{uint32(len(b)), &b[0]}
	}
	result, _, err := proc.Call(uintptr(unsafe.Pointer(&in)), 0, 0, 0, 0, 1, uintptr(unsafe.Pointer(&out)))
	runtime.KeepAlive(b)
	if result == 0 {
		return nil, err
	}
	defer releaseLocal.Call(uintptr(unsafe.Pointer(out.data)))
	return append([]byte(nil), unsafe.Slice(out.data, int(out.size))...), nil
}

func protectPrivate(b []byte) ([]byte, error)   { return winCrypt(encryptData, b) }
func unprotectPrivate(b []byte) ([]byte, error) { return winCrypt(decryptData, b) }

func replacePrivateFile(src, dst string) error {
	s, err := syscall.UTF16PtrFromString(src)
	if err != nil {
		return err
	}
	d, err := syscall.UTF16PtrFromString(dst)
	if err != nil {
		return err
	}
	// MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH
	ok, _, err := moveFileEx.Call(uintptr(unsafe.Pointer(s)), uintptr(unsafe.Pointer(d)), 9)
	if ok == 0 {
		return err
	}
	return nil
}

func acquireHostLock(f *os.File) error {
	var overlap syscall.Overlapped
	// Immediate, exclusive lock. Windows releases it when the process exits.
	ok, _, err := lockHostFile.Call(f.Fd(), 3, 0, 1, 0, uintptr(unsafe.Pointer(&overlap)))
	if ok == 0 {
		return err
	}
	return nil
}
