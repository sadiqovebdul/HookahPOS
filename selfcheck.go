package main

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"sync"
	"time"
)

// selfCheck is one line of the "Проверка системы" screen. The frontend turns ID + Status into a translated sentence;
// Detail carries the raw facts (free space, error text).
type selfCheck struct {
	ID     string `json:"id"`
	Status string `json:"status"` // ok | warn | bad | skip
	Detail string `json:"detail,omitempty"`
}

const (
	diskWarnBytes = 1 << 30   // 1 GB
	diskBadBytes  = 200 << 20 // 200 MB
)

func (a *app) checkDisk() selfCheck {
	free, err := diskFree(a.dir)
	if err != nil {
		return selfCheck{"disk", "warn", err.Error()}
	}
	detail := fmt.Sprintf("%.1f GB", float64(free)/float64(1<<30))
	switch {
	case free < diskBadBytes:
		return selfCheck{"disk", "bad", detail}
	case free < diskWarnBytes:
		return selfCheck{"disk", "warn", detail}
	}
	return selfCheck{"disk", "ok", detail}
}

func (a *app) checkWrite() selfCheck {
	name := filepath.Join(a.dir, ".selfcheck.tmp")
	if err := os.WriteFile(name, []byte("ok"), 0o600); err != nil {
		return selfCheck{"write", "bad", err.Error()}
	}
	b, err := os.ReadFile(name)
	_ = os.Remove(name)
	if err != nil || string(b) != "ok" {
		return selfCheck{"write", "bad", "read back failed"}
	}
	return selfCheck{"write", "ok", a.dir}
}

func (a *app) checkDB() selfCheck {
	var res string
	if err := a.db.QueryRow("PRAGMA integrity_check").Scan(&res); err != nil {
		return selfCheck{"db", "bad", err.Error()}
	}
	if res != "ok" {
		return selfCheck{"db", "bad", res}
	}
	size := ""
	if st, err := os.Stat(filepath.Join(a.dir, "HookahPOS.db")); err == nil {
		size = fmt.Sprintf("%.1f MB", float64(st.Size())/float64(1<<20))
	}
	return selfCheck{"db", "ok", size}
}

func (a *app) checkLicense() selfCheck {
	if a.lic == nil {
		return selfCheck{"license", "warn", "not initialised"}
	}
	st := a.lic.status(a.clock())
	switch {
	case !st.Active:
		return selfCheck{"license", "bad", st.Reason}
	case st.State == "trial":
		return selfCheck{"license", "warn", fmt.Sprintf("trial:%d", st.DaysLeft)}
	case !st.Unlimited && st.DaysLeft <= 14:
		return selfCheck{"license", "warn", fmt.Sprintf("days:%d", st.DaysLeft)}
	case st.Unlimited:
		return selfCheck{"license", "ok", "unlimited"}
	}
	return selfCheck{"license", "ok", fmt.Sprintf("days:%d", st.DaysLeft)}
}

func (a *app) checkBackupDir() selfCheck {
	a.mu.Lock()
	ex := a.extra
	a.mu.Unlock()
	if ex.Dir == "" {
		return selfCheck{"backupdir", "skip", ""}
	}
	if ex.LastError != "" {
		return selfCheck{"backupdir", "bad", ex.LastError}
	}
	return selfCheck{"backupdir", "ok", ex.Dir}
}

func (a *app) checkGitHub() selfCheck {
	var rel ghRelease
	if err := ghGet(releaseAPI, &rel); err != nil {
		var denied *ghDenied
		if errors.As(err, &denied) {
			// the API said no (usually its hourly limit); the public releases page still shows whether GitHub is reachable
			if tag, werr := latestTagFromWeb(); werr == nil {
				return selfCheck{"github", "ok", tag + " (сайт GitHub доступен; запросы программы к API временно ограничены: " + err.Error() + ")"}
			}
		}
		return selfCheck{"github", "warn", err.Error()}
	}
	return selfCheck{"github", "ok", rel.Tag}
}

func (a *app) checkTelegram() selfCheck {
	a.mu.Lock()
	token := a.cfg.TelegramToken
	a.mu.Unlock()
	if token == "" {
		return selfCheck{"telegram", "skip", ""}
	}
	r, err := tgCall(token, "getMe", nil)
	if err != nil {
		return selfCheck{"telegram", "bad", err.Error()}
	}
	if !r.OK {
		return selfCheck{"telegram", "bad", r.Description}
	}
	return selfCheck{"telegram", "ok", ""}
}

func (a *app) checkWhatsApp() selfCheck {
	a.mu.Lock()
	token, phoneID := a.cfg.WhatsappToken, a.cfg.WhatsappPhoneID
	a.mu.Unlock()
	if token == "" || phoneID == "" {
		return selfCheck{"whatsapp", "skip", ""}
	}
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	req, _ := http.NewRequestWithContext(ctx, http.MethodGet, whatsappBase+"/"+phoneID+"?fields=display_phone_number", bytes.NewReader(nil))
	req.Header.Set("Authorization", "Bearer "+token)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return selfCheck{"whatsapp", "bad", "нет связи с WhatsApp (проверьте интернет)"}
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return selfCheck{"whatsapp", "bad", fmt.Sprintf("HTTP %d", resp.StatusCode)}
	}
	return selfCheck{"whatsapp", "ok", ""}
}

// runSelfChecks runs every check (network ones in parallel) and returns them in a fixed order.
func (a *app) runSelfChecks() []selfCheck {
	fns := []func() selfCheck{a.checkDisk, a.checkWrite, a.checkDB, a.checkLicense, a.checkBackupDir, a.checkGitHub, a.checkTelegram, a.checkWhatsApp}
	out := make([]selfCheck, len(fns))
	var wg sync.WaitGroup
	for i, f := range fns {
		wg.Add(1)
		go func(i int, f func() selfCheck) {
			defer wg.Done()
			out[i] = f()
		}(i, f)
	}
	wg.Wait()
	return out
}

// selfCheckHandler runs every check (network ones in parallel) and returns them in a fixed order.
func (a *app) selfCheckHandler(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		w.Header().Set("Allow", "POST")
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	out := a.runSelfChecks()
	writeJSON(w, http.StatusOK, map[string]any{"checks": out, "version": version, "time": time.Now().Format(time.RFC3339)})
}
