//go:build windows

package main

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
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

// openBrowserPlain opens the address in an ordinary Edge window (with the address bar), where the
// app can be installed ("Install this site as an app").
func openBrowserPlain(target string) {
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
			if exec.Command(edge, "--new-window", target).Start() == nil {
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

// startInstaller runs the Inno Setup installer silently and detached from this process,
// so it keeps running after HookahPOS.exe exits. /RESTARTAPP=1 makes it start the new version.
func startInstaller(path string) error {
	cmd := exec.Command(path, "/SILENT", "/SUPPRESSMSGBOXES", "/NORESTART", "/SP-", "/RESTARTAPP=1")
	cmd.SysProcAttr = &syscall.SysProcAttr{CreationFlags: 0x00000008 | 0x00000200} // DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP
	return cmd.Start()
}

const keyWow64_64 = 0x100

// machineGUID is the Windows MachineGuid (stable for the installation of Windows).
func machineGUID() string {
	return regRead(syscall.HKEY_LOCAL_MACHINE, `SOFTWARE\Microsoft\Cryptography`, "MachineGuid", keyWow64_64)
}

func regRead(root syscall.Handle, sub, name string, extra uint32) string {
	p, err := syscall.UTF16PtrFromString(sub)
	if err != nil {
		return ""
	}
	var h syscall.Handle
	if syscall.RegOpenKeyEx(root, p, 0, syscall.KEY_READ|extra, &h) != nil {
		return ""
	}
	defer syscall.RegCloseKey(h)
	n, _ := syscall.UTF16PtrFromString(name)
	var typ, size uint32
	if syscall.RegQueryValueEx(h, n, nil, &typ, nil, &size) != nil || size == 0 || size > 1<<16 {
		return ""
	}
	buf := make([]uint16, size/2+2)
	size = uint32(len(buf) * 2)
	if syscall.RegQueryValueEx(h, n, nil, &typ, (*byte)(unsafe.Pointer(&buf[0])), &size) != nil {
		return ""
	}
	return syscall.UTF16ToString(buf)
}

func regReadString(sub, name string) string {
	return regRead(syscall.HKEY_CURRENT_USER, sub, name, 0)
}

func regWriteString(sub, name, value string) {
	p, err := syscall.UTF16PtrFromString(sub)
	if err != nil {
		return
	}
	n, _ := syscall.UTF16PtrFromString(name)
	v, err := syscall.UTF16FromString(value)
	if err != nil || len(v) == 0 {
		return
	}
	adv := syscall.NewLazyDLL("advapi32.dll")
	var h syscall.Handle
	var disp uint32
	const keyWrite = 0x20006
	// RegCreateKeyExW(HKEY_CURRENT_USER, sub, 0, NULL, 0, KEY_WRITE, NULL, &h, &disp)
	r, _, _ := adv.NewProc("RegCreateKeyExW").Call(uintptr(syscall.HKEY_CURRENT_USER), uintptr(unsafe.Pointer(p)), 0, 0, 0, keyWrite, 0, uintptr(unsafe.Pointer(&h)), uintptr(unsafe.Pointer(&disp)))
	if r != 0 {
		return
	}
	defer syscall.RegCloseKey(h)
	// RegSetValueExW(h, name, 0, REG_SZ, data, bytes)
	adv.NewProc("RegSetValueExW").Call(uintptr(h), uintptr(unsafe.Pointer(n)), 0, syscall.REG_SZ, uintptr(unsafe.Pointer(&v[0])), uintptr(len(v)*2))
}

// diskFree returns the bytes available to the user on the drive that holds dir.
func diskFree(dir string) (uint64, error) {
	p, err := syscall.UTF16PtrFromString(dir)
	if err != nil {
		return 0, err
	}
	var avail, total, free uint64
	r, _, e := syscall.NewLazyDLL("kernel32.dll").NewProc("GetDiskFreeSpaceExW").Call(
		uintptr(unsafe.Pointer(p)), uintptr(unsafe.Pointer(&avail)), uintptr(unsafe.Pointer(&total)), uintptr(unsafe.Pointer(&free)))
	if r == 0 {
		return 0, e
	}
	return avail, nil
}

// platformReport lists Windows facts for the support report: Windows build, Edge version, and whether the
// hookahpos:// link (used by the "program is not running" page) is registered for this user.
func platformReport() []string {
	const nt = `SOFTWARE\Microsoft\Windows NT\CurrentVersion`
	win := strings.TrimSpace(regRead(syscall.HKEY_LOCAL_MACHINE, nt, "ProductName", keyWow64_64) + " " + regRead(syscall.HKEY_LOCAL_MACHINE, nt, "DisplayVersion", keyWow64_64))
	edge := regRead(syscall.HKEY_CURRENT_USER, `Software\Microsoft\Edge\BLBeacon`, "version", 0)
	if edge == "" {
		edge = regRead(syscall.HKEY_LOCAL_MACHINE, `SOFTWARE\Microsoft\EdgeUpdate\Clients\{56EB18F8-B008-4CBD-B6D2-8C97FE7E9062}`, "pv", 0x200) // 32-bit view
	}
	cmd := regRead(syscall.HKEY_CURRENT_USER, `Software\Classes\hookahpos\shell\open\command`, "", 0)
	proto := "НЕ зарегистрирована (кнопка «Запустить программу» на странице ошибки не сработает)"
	if cmd != "" {
		proto = "зарегистрирована: " + cmd
	}
	out := []string{
		"Windows: " + orDash(win) + ", сборка " + orDash(regRead(syscall.HKEY_LOCAL_MACHINE, nt, "CurrentBuild", keyWow64_64)),
		"Microsoft Edge: " + orDash(edge),
		"Ссылка hookahpos://: " + proto,
	}
	if ad := os.Getenv("APPDATA"); ad != "" {
		_, err := os.Stat(filepath.Join(ad, `Microsoft\Windows\Start Menu\Programs\Startup\HookahPOS.lnk`))
		out = append(out, fmt.Sprintf("Автозапуск при входе в Windows: %v", err == nil))
	}
	if _, err := os.Stat(`C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe`); err != nil {
		if _, err2 := os.Stat(`C:\Program Files\Microsoft\Edge\Application\msedge.exe`); err2 != nil {
			out = append(out, "msedge.exe в Program Files не найден (откроется браузер по умолчанию)")
		}
	}
	return out
}

func orDash(s string) string {
	if strings.TrimSpace(s) == "" {
		return "—"
	}
	return s
}
