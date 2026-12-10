//go:build !windows

package main

import (
	"log"
	"os"
	"syscall"
)

// Non-Windows stubs exist only so the server logic can be compiled and tested on any OS.

func openBrowser(target string) { log.Printf("open %s", target) }

func openBrowserPlain(target string) { log.Printf("open (plain) %s", target) }

func showError(title, text string) { log.Printf("%s: %s", title, text) }

// startInstaller is only recorded on non-Windows systems (tests): nothing is executed.
func startInstaller(path string) error {
	log.Printf("would start installer %s", path)
	return nil
}

// machineGUID identifies this computer for licensing (Linux: /etc/machine-id; used by tests only).
func machineGUID() string {
	if v := os.Getenv("HOOKAHPOS_MACHINE_GUID"); v != "" {
		return v
	}
	b, _ := os.ReadFile("/etc/machine-id")
	return string(b)
}

func regReadString(sub, name string) string { return "" }

func regWriteString(sub, name, value string) {}

// diskFree returns the bytes available to the user on the drive that holds dir.
func diskFree(dir string) (uint64, error) {
	var st syscall.Statfs_t
	if err := syscall.Statfs(dir, &st); err != nil {
		return 0, err
	}
	return uint64(st.Bavail) * uint64(st.Bsize), nil
}

// platformReport: extra platform facts for the support report (Windows only).
func platformReport() []string { return nil }
