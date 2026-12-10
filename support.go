package main

import (
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"sort"
	"strings"
	"time"
)

// The "Отчёт для поддержки" button: one plain-text page with everything a person needs to see why the program misbehaves on
// somebody's Windows. It is built on demand, shown on screen and only leaves the computer if the owner copies it and sends it.
// No sales, customers or passwords are included; secrets that could appear in the log are masked.

var secretRe = regexp.MustCompile(`\d{6,}:[A-Za-z0-9_-]{30,}`) // Telegram bot token

func (a *app) maskSecrets(s string) string {
	s = secretRe.ReplaceAllString(s, "<bot-token>")
	a.mu.Lock()
	secrets := []string{a.cfg.MobileToken, a.cfg.TelegramToken, a.cfg.WhatsappToken}
	a.mu.Unlock()
	for _, v := range secrets {
		if len(v) >= 6 {
			s = strings.ReplaceAll(s, v, "<secret>")
		}
	}
	return s
}

func tailLines(path string, n int, maxBytes int64) string {
	f, err := os.Open(path)
	if err != nil {
		return "(нет файла: " + filepath.Base(path) + ")"
	}
	defer f.Close()
	st, err := f.Stat()
	if err != nil {
		return ""
	}
	start := int64(0)
	if st.Size() > maxBytes {
		start = st.Size() - maxBytes
	}
	buf := make([]byte, st.Size()-start)
	if _, err := f.ReadAt(buf, start); err != nil && len(buf) > 0 {
		return ""
	}
	lines := strings.Split(strings.TrimRight(string(buf), "\r\n"), "\n")
	if start > 0 && len(lines) > 0 {
		lines = lines[1:] // the first line is cut in the middle
	}
	if len(lines) > n {
		lines = lines[len(lines)-n:]
	}
	return strings.Join(lines, "\n")
}

func (a *app) supportReport() string {
	var b strings.Builder
	w := func(format string, args ...any) { fmt.Fprintf(&b, format+"\n", args...) }
	exe, _ := os.Executable()
	w("== HookahPOS: отчёт для поддержки ==")
	w("Версия: %s", version)
	w("Время: %s", time.Now().Format("2006-01-02 15:04:05 -07:00"))
	w("Система: %s/%s, процессоров: %d, Go %s", runtime.GOOS, runtime.GOARCH, runtime.NumCPU(), runtime.Version())
	w("Программа: %s", exe)
	w("Папка данных: %s", a.dir)
	for _, l := range platformReport() {
		w("%s", l)
	}
	if free, err := diskFree(a.dir); err == nil {
		w("Свободно на диске: %.1f ГБ", float64(free)/(1<<30))
	}

	w("\n-- Файлы в папке данных --")
	if ents, err := os.ReadDir(a.dir); err == nil {
		sort.Slice(ents, func(i, j int) bool { return ents[i].Name() < ents[j].Name() })
		for _, e := range ents {
			if info, err := e.Info(); err == nil {
				if e.IsDir() {
					n := 0
					if sub, err := os.ReadDir(filepath.Join(a.dir, e.Name())); err == nil {
						n = len(sub)
					}
					w("%s/  (файлов: %d)", e.Name(), n)
				} else {
					w("%s  %d КБ  %s", e.Name(), (info.Size()+1023)/1024, info.ModTime().Format("2006-01-02 15:04"))
				}
			}
		}
	}

	a.mu.Lock()
	mobileOn, mobileErr, tlsErr := a.cfg.MobileEnabled, a.mobileErr, a.mobileTLSErr
	hasTLS := a.mobileTLS != nil
	extra := a.cfg.ExtraBackupDir
	tgOn := a.cfg.TelegramToken != ""
	waOn := a.cfg.WhatsappToken != ""
	a.mu.Unlock()
	w("\n-- Настройки --")
	w("Доступ с телефона: %v (ошибка: %q; https-порт: %v, ошибка: %q)", mobileOn, mobileErr, hasTLS, tlsErr)
	w("Доп. папка копий: %q", extra)
	w("Telegram настроен: %v; WhatsApp настроен: %v", tgOn, waOn)

	w("\n-- Проверка системы --")
	for _, c := range a.runSelfChecks() {
		line := c.ID + ": " + c.Status
		if c.Detail != "" {
			line += " (" + c.Detail + ")"
		}
		w("%s", line)
	}

	w("\n-- Журнал HookahPOS.log (последние строки) --")
	w("%s", tailLines(filepath.Join(a.dir, "HookahPOS.log"), 120, 64<<10))
	return a.maskSecrets(b.String())
}

func (a *app) supportReportHandler(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		w.Header().Set("Allow", "GET")
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"text": a.supportReport()})
}
