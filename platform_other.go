//go:build !windows

package main

import "log"

// Non-Windows stubs exist only so the server logic can be compiled and tested on any OS.

func openBrowser(target string) { log.Printf("open %s", target) }

func showError(title, text string) { log.Printf("%s: %s", title, text) }

// startInstaller is only recorded on non-Windows systems (tests): nothing is executed.
func startInstaller(path string) error {
	log.Printf("would start installer %s", path)
	return nil
}
