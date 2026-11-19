//go:build windows

package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"syscall"
	"unsafe"
)

// openBrowser opens the app in a standalone Microsoft Edge window ("app mode");
// without Edge it falls back to the default browser.
func openBrowser(target string) {
	if os.Getenv("HOOKAHPOS_NO_BROWSER") != "" {
		return
	}
	for _, env := range []string{"ProgramFiles", "ProgramFiles(x86)", "LOCALAPPDATA"} {
		base := os.Getenv(env)
		if base == "" {
			continue
		}
		edge := filepath.Join(base, `Microsoft\Edge\Application\msedge.exe`)
		if _, err := os.Stat(edge); err == nil {
			if exec.Command(edge, "--app="+target).Start() == nil {
				return
			}
		}
	}
	shell := syscall.NewLazyDLL("shell32.dll").NewProc("ShellExecuteW")
	verb, _ := syscall.UTF16PtrFromString("open")
	url, _ := syscall.UTF16PtrFromString(target)
	shell.Call(0, uintptr(unsafe.Pointer(verb)), uintptr(unsafe.Pointer(url)), 0, 0, 1)
}

// showError shows a message box: the app is built as a GUI program and has no console.
func showError(title, text string) {
	if os.Getenv("HOOKAHPOS_NO_BROWSER") != "" {
		return
	}
	t, _ := syscall.UTF16PtrFromString(title)
	m, _ := syscall.UTF16PtrFromString(text)
	const mbIconError = 0x10
	syscall.NewLazyDLL("user32.dll").NewProc("MessageBoxW").Call(0, uintptr(unsafe.Pointer(m)), uintptr(unsafe.Pointer(t)), mbIconError)
}
