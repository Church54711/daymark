//go:build windows

package main

import (
	"strconv"
	"syscall"
	"testing"
)

// Render the linked RT_GROUP_ICON just as a desktop window would. A valid icon
// resource can still contain almost entirely transparent frames.
func TestWindowsAppIconArtwork(t *testing.T) {
	gdi := syscall.NewLazyDLL("gdi32.dll")
	getPixel := gdi.NewProc("GetPixel")
	instance, _, _ := kernelDLL.NewProc("GetModuleHandleW").Call(0)
	for _, size := range []uintptr{16, 20, 24, 32, 40, 48, 64, 128, 256} {
		t.Run(strconv.Itoa(int(size)), func(t *testing.T) {
			icon, _, err := hostUser32.NewProc("LoadImageW").Call(instance, 1, 1, size, size, 0)
			if icon == 0 {
				t.Fatalf("load embedded application icon: %v", err)
			}
			defer hostUser32.NewProc("DestroyIcon").Call(icon)
			dc, _, _ := gdi.NewProc("CreateCompatibleDC").Call(0)
			defer gdi.NewProc("DeleteDC").Call(dc)
			bitmap, _, _ := gdi.NewProc("CreateBitmap").Call(size, size, 1, 32, 0)
			defer gdi.NewProc("DeleteObject").Call(bitmap)
			prior, _, _ := gdi.NewProc("SelectObject").Call(dc, bitmap)
			defer gdi.NewProc("SelectObject").Call(dc, prior)
			drawn, _, err := hostUser32.NewProc("DrawIconEx").Call(dc, 0, 0, icon, size, size, 0, 0, 3)
			if drawn == 0 {
				t.Fatalf("draw embedded application icon: %v", err)
			}
			green, sunrise, sampled := 0, 0, 0
			step := size / 16
			for y := step / 2; y < size; y += step {
				for x := step / 2; x < size; x += step {
					color, _, _ := getPixel.Call(dc, x, y)
					r, g, b := byte(color), byte(color>>8), byte(color>>16)
					if r < 80 && g > r && g > b {
						green++
					}
					if r > 160 && g > 150 && b < g {
						sunrise++
					}
					sampled++
				}
			}
			if green < sampled/3 || sunrise < sampled/20 {
				t.Fatalf("incomplete sunrise artwork: %d green and %d light pixels out of %d samples", green, sunrise, sampled)
			}
		})
	}
}
