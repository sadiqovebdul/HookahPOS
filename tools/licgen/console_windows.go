//go:build windows

package main

import "syscall"

// Show Russian text correctly in the Windows console (UTF-8 code page).
func init() {
	k := syscall.NewLazyDLL("kernel32.dll")
	k.NewProc("SetConsoleOutputCP").Call(65001)
	k.NewProc("SetConsoleCP").Call(65001)
}
