//go:build windows

package main

import (
	"errors"
	"runtime"
	"sync"
	"syscall"
	"unsafe"
)

var hostUser32 = syscall.NewLazyDLL("user32.dll")
var hostShell32 = syscall.NewLazyDLL("shell32.dll")
var hostNotify = hostShell32.NewProc("Shell_NotifyIconW")

type trayWindowClass struct {
	Size, Style                        uint32
	WndProc                            uintptr
	ClassExtra, WindowExtra            int32
	Instance, Icon, Cursor, Background uintptr
	MenuName, ClassName                *uint16
	SmallIcon                          uintptr
}
type trayPoint struct{ X, Y int32 }
type trayMessage struct {
	Window         uintptr
	Message        uint32
	WParam, LParam uintptr
	Time           uint32
	Point          trayPoint
	Private        uint32
}
type trayIconData struct {
	Size                uint32
	Window              uintptr
	ID, Flags, Callback uint32
	Icon                uintptr
	Tip                 [128]uint16
	State, StateMask    uint32
	Info                [256]uint16
	Timeout             uint32
	InfoTitle           [64]uint16
	InfoFlags           uint32
	GUID                [16]byte
	BalloonIcon         uintptr
}

func u16Tray(s string) *uint16 { v, _ := syscall.UTF16PtrFromString(s); return v }
func showHostError(err error) {
	hostUser32.NewProc("MessageBoxW").Call(0, uintptr(unsafe.Pointer(u16Tray(err.Error()))), uintptr(unsafe.Pointer(u16Tray("Daymark could not open"))), 0x10)
}

func confirmLedgerRecovery(message string) bool {
	// MB_YESNO | MB_ICONWARNING | MB_DEFBUTTON2 (decline by default).
	choice, _, _ := hostUser32.NewProc("MessageBoxW").Call(0, uintptr(unsafe.Pointer(u16Tray(message))), uintptr(unsafe.Pointer(u16Tray("Restore Daymark's previous save?"))), 0x134)
	return choice == 6
}

func startHostTray(open, quit func()) (func(), error) {
	type trayReady struct {
		window uintptr
		err    error
	}
	ready := make(chan trayReady, 1)
	done := make(chan struct{})
	go func() {
		runtime.LockOSThread()
		defer runtime.UnlockOSThread()
		defer close(done)
		instance, _, _ := kernelDLL.NewProc("GetModuleHandleW").Call(0)
		className := u16Tray("DaymarkTray_" + randomToken())
		var data trayIconData
		const trayCallback = 0x8001
		const openID = 101
		const quitID = 102
		explorerReady, _, _ := hostUser32.NewProc("RegisterWindowMessageW").Call(uintptr(unsafe.Pointer(u16Tray("TaskbarCreated"))))
		addIcon := func() bool { ok, _, _ := hostNotify.Call(0, uintptr(unsafe.Pointer(&data))); return ok != 0 }
		choose := func(hwnd uintptr) {
			menu, _, _ := hostUser32.NewProc("CreatePopupMenu").Call()
			if menu == 0 {
				return
			}
			defer hostUser32.NewProc("DestroyMenu").Call(menu)
			appendMenu := hostUser32.NewProc("AppendMenuW")
			appendMenu.Call(menu, 0, openID, uintptr(unsafe.Pointer(u16Tray("Open Daymark"))))
			appendMenu.Call(menu, 0x800, 0, 0)
			appendMenu.Call(menu, 0, quitID, uintptr(unsafe.Pointer(u16Tray("Quit Daymark"))))
			var pt trayPoint
			hostUser32.NewProc("GetCursorPos").Call(uintptr(unsafe.Pointer(&pt)))
			hostUser32.NewProc("SetForegroundWindow").Call(hwnd)
			selected, _, _ := hostUser32.NewProc("TrackPopupMenu").Call(menu, 0x100|2, uintptr(pt.X), uintptr(pt.Y), 0, hwnd, 0)
			hostUser32.NewProc("PostMessageW").Call(hwnd, 0, 0, 0)
			switch selected {
			case openID:
				go open()
			case quitID:
				go quit()
			}
		}
		proc := syscall.NewCallback(func(hwnd, msg, wp, lp uintptr) uintptr {
			switch {
			case msg == trayCallback:
				switch lp {
				case 0x202:
					go open()
				case 0x205, 0x7b:
					choose(hwnd)
				}
			case msg == 0x10:
				hostUser32.NewProc("DestroyWindow").Call(hwnd)
			case msg == 0x2:
				hostNotify.Call(2, uintptr(unsafe.Pointer(&data)))
				hostUser32.NewProc("PostQuitMessage").Call(0)
			case explorerReady != 0 && msg == explorerReady:
				addIcon()
			default:
				r, _, _ := hostUser32.NewProc("DefWindowProcW").Call(hwnd, msg, wp, lp)
				return r
			}
			return 0
		})
		class := trayWindowClass{WndProc: proc, Instance: instance, ClassName: className}
		class.Size = uint32(unsafe.Sizeof(class))
		atom, _, err := hostUser32.NewProc("RegisterClassExW").Call(uintptr(unsafe.Pointer(&class)))
		if atom == 0 {
			ready <- trayReady{err: err}
			return
		}
		defer hostUser32.NewProc("UnregisterClassW").Call(uintptr(unsafe.Pointer(className)), instance)
		hwnd, _, err := hostUser32.NewProc("CreateWindowExW").Call(0, uintptr(unsafe.Pointer(className)), 0, 0, 0, 0, 0, 0, 0, 0, instance, 0)
		if hwnd == 0 {
			ready <- trayReady{err: err}
			return
		}
		icon, _, _ := hostUser32.NewProc("LoadIconW").Call(instance, 1)
		if icon == 0 {
			icon, _, _ = hostUser32.NewProc("LoadIconW").Call(0, 32512)
		}
		data = trayIconData{Window: hwnd, ID: 1, Flags: 1 | 2 | 4, Callback: trayCallback, Icon: icon}
		data.Size = uint32(unsafe.Sizeof(data))
		tip, _ := syscall.UTF16FromString("Daymark · Personal finance")
		copy(data.Tip[:], tip)
		if !addIcon() {
			hostUser32.NewProc("DestroyWindow").Call(hwnd)
			ready <- trayReady{err: errors.New("Windows notification area is unavailable")}
			return
		}
		ready <- trayReady{window: hwnd}
		var msg trayMessage
		for {
			code, _, _ := hostUser32.NewProc("GetMessageW").Call(uintptr(unsafe.Pointer(&msg)), 0, 0, 0)
			if int32(code) <= 0 {
				break
			}
			hostUser32.NewProc("TranslateMessage").Call(uintptr(unsafe.Pointer(&msg)))
			hostUser32.NewProc("DispatchMessageW").Call(uintptr(unsafe.Pointer(&msg)))
		}
	}()
	result := <-ready
	if result.err != nil {
		return nil, result.err
	}
	var once sync.Once
	return func() { once.Do(func() { hostUser32.NewProc("PostMessageW").Call(result.window, 0x10, 0, 0); <-done }) }, nil
}
