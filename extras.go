package main

// Features added on top of the core server (kept apart from main.go on purpose):
//   - config.json: settings that belong to the program, not to the shop data;
//   - an extra backup folder (USB stick, OneDrive/Google Drive folder, network disk);
//   - an optional read-only "reports on the phone" server for the shop's Wi-Fi;
//   - installing a newer version (from GitHub Releases or from a file the user uploads).

import (
	"archive/zip"
	"bytes"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"
)

const (
	extraKeep  = 30
	updateRepo = "sadiqovebdul/HookahPOS"
)

// mobileListen is a variable so tests can bind a random loopback port.
var mobileListen = "0.0.0.0:17832"

// runInstaller starts the downloaded installer; tests replace it so no real program is ever run.
var runInstaller = startInstaller

// ---------------------------------------------------------------- config

type config struct {
	ExtraBackupDir string `json:"extraBackupDir"`
	MobileEnabled  bool   `json:"mobileEnabled"`
	MobileToken    string `json:"mobileToken"`
	TelegramToken  string `json:"telegramToken,omitempty"` // bot token: stays on this computer, never sent to the browser
	TelegramChat   string `json:"telegramChat,omitempty"`
	// WhatsApp Business Cloud API (token stays on this computer, like the Telegram one)
	WhatsappToken    string `json:"whatsappToken,omitempty"`
	WhatsappPhoneID  string `json:"whatsappPhoneId,omitempty"`
	WhatsappTo       string `json:"whatsappTo,omitempty"`
	WhatsappTemplate string `json:"whatsappTemplate,omitempty"`
	WhatsappLang     string `json:"whatsappLang,omitempty"`
}

type extraStatus struct {
	Dir       string `json:"dir"`
	LastOK    string `json:"lastOk"`    // RFC3339 time of the last successful copy
	LastFile  string `json:"lastFile"`  // name of the backup that was copied
	LastError string `json:"lastError"` // empty when the last attempt worked
	Checked   string `json:"checked"`   // RFC3339 time of the last attempt
}

type failBucket struct {
	n     int
	reset time.Time
}

func (a *app) configPath() string { return filepath.Join(a.dir, "config.json") }

func (a *app) loadConfig() {
	a.mu.Lock()
	defer a.mu.Unlock()
	data, err := os.ReadFile(a.configPath())
	if err != nil {
		return
	}
	var c config
	if json.Unmarshal(data, &c) != nil {
		log.Printf("config.json is damaged and was ignored")
		return
	}
	a.cfg = c
	a.extra.Dir = c.ExtraBackupDir
}

// saveConfigLocked writes config.json atomically. a.mu must be held.
func (a *app) saveConfigLocked() error {
	data, err := json.MarshalIndent(a.cfg, "", "  ")
	if err != nil {
		return err
	}
	tmp := a.configPath() + ".tmp"
	if err := os.WriteFile(tmp, data, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, a.configPath())
}

func newToken() string {
	const alphabet = "abcdefghjkmnpqrstuvwxyz23456789" // 31 characters, no look-alikes (0/o, 1/l/i)
	r := make([]byte, 12)
	if _, err := rand.Read(r); err != nil {
		panic(err)
	}
	out := make([]byte, 12)
	for i := range out {
		out[i] = alphabet[int(r[i])%len(alphabet)] // tiny modulo bias is irrelevant for a LAN link secret
	}
	return string(out)
}

// ---------------------------------------------------------------- extra backup folder

func (a *app) extraInfo() extraStatus {
	a.mu.Lock()
	defer a.mu.Unlock()
	e := a.extra
	e.Dir = a.cfg.ExtraBackupDir
	return e
}

// checkWritableDir makes sure files can be created in dir.
func checkWritableDir(dir string) error {
	if !filepath.IsAbs(dir) {
		return errors.New("укажите полный путь, например D:\\Backups или C:\\Users\\Имя\\OneDrive\\HookahPOS")
	}
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	probe := filepath.Join(dir, ".hookahpos-write-test")
	if err := os.WriteFile(probe, []byte("ok"), 0o600); err != nil {
		return err
	}
	return os.Remove(probe)
}

// syncExtraBackup copies the newest local backup into the extra folder (if one is set)
// and keeps the newest extraKeep copies there. The result is remembered for the UI.
func (a *app) syncExtraBackup() {
	a.mu.Lock()
	dir := a.cfg.ExtraBackupDir
	a.mu.Unlock()
	if dir == "" {
		return
	}
	list, err := a.listBackups()
	if err == nil && len(list) == 0 {
		return // nothing to copy yet (empty database)
	}
	file := ""
	if err == nil {
		file = list[0].Name
		err = a.copyToExtra(dir, file)
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.cfg.ExtraBackupDir != dir {
		return // changed while copying
	}
	now := time.Now().Format(time.RFC3339)
	a.extra.Dir = dir
	a.extra.Checked = now
	if err != nil {
		a.extra.LastError = err.Error()
		log.Printf("extra backup to %s failed: %v", dir, err)
		return
	}
	a.extra.LastError = ""
	a.extra.LastOK = now
	a.extra.LastFile = file
}

func (a *app) copyToExtra(dir, name string) error {
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	src := filepath.Join(a.backupDir(), name)
	dst := filepath.Join(dir, name)
	if si, err := os.Stat(src); err != nil {
		return err
	} else if di, err := os.Stat(dst); err == nil && di.Size() == si.Size() {
		return nil // already there
	}
	tmp := dst + ".tmp"
	if err := copyFile(src, tmp); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	if err := os.Rename(tmp, dst); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		return nil
	}
	var names []string
	for _, e := range entries {
		if !e.IsDir() && backupNameRe.MatchString(e.Name()) {
			names = append(names, e.Name())
		}
	}
	sort.Strings(names)
	for len(names) > extraKeep {
		_ = os.Remove(filepath.Join(dir, names[0]))
		names = names[1:]
	}
	return nil
}

// ---------------------------------------------------------------- routes

func (a *app) extraRoutes(mux *http.ServeMux) {
	mux.HandleFunc("/api/config/backup-dir", a.backupDirHandler)
	mux.HandleFunc("/api/mobile", a.mobileSettingsHandler)
	mux.HandleFunc("/api/phone-inventory", a.phoneInvHandler)
	mux.HandleFunc("/api/support-report", a.supportReportHandler)
	mux.HandleFunc("/api/update/check", a.updateCheckHandler)
	mux.HandleFunc("/api/update/releases", a.updateReleasesHandler)
	mux.HandleFunc("/api/update/install", a.updateInstallHandler)
	mux.HandleFunc("/api/update/upload", a.updateUploadHandler)
	mux.HandleFunc("/api/selfcheck", a.selfCheckHandler)
	mux.HandleFunc("/api/telegram", a.telegramSettingsHandler)
	mux.HandleFunc("/api/telegram/detect", a.telegramDetectHandler)
	mux.HandleFunc("/api/telegram/send", a.telegramSendHandler)
	mux.HandleFunc("/api/open-browser", func(w http.ResponseWriter, r *http.Request) {
		if !readJSONBody(w, r, &struct{}{}) {
			return
		}
		openBrowserPlain(appURL) // a fixed address: nothing from the request is opened
		writeJSON(w, http.StatusOK, map[string]any{"ok": true})
	})
	mux.HandleFunc("/api/whatsapp", a.whatsappSettingsHandler)
	mux.HandleFunc("/api/whatsapp/send", a.whatsappSendHandler)
}

func readJSONBody(w http.ResponseWriter, r *http.Request, v any) bool {
	return readJSONBodyN(w, r, v, 8192)
}

func readJSONBodyN(w http.ResponseWriter, r *http.Request, v any, limit int64) bool {
	if r.Method != http.MethodPost {
		w.Header().Set("Allow", "POST")
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return false
	}
	r.Body = http.MaxBytesReader(w, r.Body, limit)
	body, err := io.ReadAll(r.Body)
	if err != nil || (len(body) > 0 && json.Unmarshal(body, v) != nil) {
		http.Error(w, "bad request", http.StatusBadRequest)
		return false
	}
	return true
}

func (a *app) backupDirHandler(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Dir string `json:"dir"`
	}
	if !readJSONBody(w, r, &req) {
		return
	}
	dir := strings.TrimSpace(strings.Trim(strings.TrimSpace(req.Dir), `"`))
	if dir != "" {
		if err := checkWritableDir(dir); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
			return
		}
		dir = filepath.Clean(dir)
	}
	a.mu.Lock()
	a.cfg.ExtraBackupDir = dir
	a.extra = extraStatus{Dir: dir}
	err := a.saveConfigLocked()
	a.mu.Unlock()
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"ok": false, "error": err.Error()})
		return
	}
	if dir != "" {
		// A fresh copy right away, so the user sees the folder work.
		if err := a.backupIfDue(true); err != nil {
			log.Printf("backup after setting extra dir: %v", err)
		}
		a.syncExtraBackup()
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "extra": a.extraInfo()})
}

// ---------------------------------------------------------------- phone (LAN) server

func lanIPs() []string {
	var out []string
	ifs, err := net.InterfaceAddrs()
	if err != nil {
		return out
	}
	for _, ad := range ifs {
		ipn, ok := ad.(*net.IPNet)
		if !ok {
			continue
		}
		ip := ipn.IP.To4()
		if ip == nil || ip.IsLoopback() || ip.IsLinkLocalUnicast() || !ip.IsPrivate() {
			continue
		}
		out = append(out, ip.String())
	}
	sort.Strings(out)
	return out
}

func (a *app) mobileInfo() map[string]any {
	a.mu.Lock()
	defer a.mu.Unlock()
	info := map[string]any{"enabled": a.cfg.MobileEnabled, "error": a.mobileErr, "urls": []string{}}
	if !a.cfg.MobileEnabled {
		return info
	}
	port := "17832"
	if a.mobile != nil {
		if _, p, err := net.SplitHostPort(a.mobile.Addr); err == nil {
			port = p
		}
	}
	urls := []string{}
	for _, ip := range lanIPs() {
		urls = append(urls, "http://"+ip+":"+port+"/#"+a.cfg.MobileToken)
	}
	info["urls"] = urls
	// camera pages need HTTPS: the same phone server on a second port with a self-signed certificate
	secure := []string{}
	if a.mobileTLS != nil {
		if _, p, err := net.SplitHostPort(a.mobileTLS.Addr); err == nil {
			for _, ip := range lanIPs() {
				secure = append(secure, "https://"+ip+":"+p+"/inv#"+a.cfg.MobileToken)
			}
		}
	}
	info["secureUrls"] = secure
	info["secureError"] = a.mobileTLSErr
	info["token"] = a.cfg.MobileToken
	return info
}

func (a *app) mobileSettingsHandler(w http.ResponseWriter, r *http.Request) {
	if r.Method == http.MethodGet {
		writeJSON(w, http.StatusOK, a.mobileInfo())
		return
	}
	var req struct {
		Enabled    bool `json:"enabled"`
		Regenerate bool `json:"regenerate"`
	}
	if !readJSONBody(w, r, &req) {
		return
	}
	a.mu.Lock()
	a.cfg.MobileEnabled = req.Enabled
	if req.Enabled && (a.cfg.MobileToken == "" || req.Regenerate) {
		a.cfg.MobileToken = newToken()
	}
	err := a.saveConfigLocked()
	a.mu.Unlock()
	if err != nil {
		http.Error(w, "cannot save settings", http.StatusInternalServerError)
		return
	}
	a.applyMobile()
	writeJSON(w, http.StatusOK, a.mobileInfo())
}

func (a *app) stopMobile() {
	a.mu.Lock()
	srv, tlsSrv := a.mobile, a.mobileTLS
	a.mobile, a.mobileTLS, a.mobileTLSErr = nil, nil, ""
	a.mu.Unlock()
	if srv != nil {
		_ = srv.Close()
	}
	if tlsSrv != nil {
		_ = tlsSrv.Close()
	}
}

// applyMobile starts or stops the phone server according to config.json.
func (a *app) applyMobile() {
	a.stopMobile()
	a.mu.Lock()
	enabled := a.cfg.MobileEnabled
	a.mobileErr = ""
	a.mu.Unlock()
	if !enabled {
		return
	}
	ln, err := net.Listen("tcp4", mobileListen)
	if err != nil {
		a.mu.Lock()
		a.mobileErr = err.Error()
		a.mu.Unlock()
		log.Printf("phone server: %v", err)
		return
	}
	srv := &http.Server{
		Addr:              ln.Addr().String(),
		Handler:           a.mobileHandler(),
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       30 * time.Second,
		WriteTimeout:      60 * time.Second,
		IdleTimeout:       60 * time.Second,
	}
	a.mu.Lock()
	a.mobile = srv
	a.mu.Unlock()
	go func() {
		if e := srv.Serve(ln); e != nil && !errors.Is(e, http.ErrServerClosed) {
			log.Printf("phone server: %v", e)
		}
	}()
	a.startMobileTLS(a.mobileHandler())
}

func privateClient(remote string) bool {
	host, _, err := net.SplitHostPort(remote)
	if err != nil {
		return false
	}
	ip := net.ParseIP(host)
	return ip != nil && (ip.IsLoopback() || ip.IsPrivate())
}

// mobileHandler serves the phone page and ONE data endpoint. It is read-only and only
// answers clients from private networks; the data needs the secret from the link.
func (a *app) mobileHandler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("X-Frame-Options", "DENY")
		w.Header().Set("Cache-Control", "no-store")
		if !privateClient(r.RemoteAddr) {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		if r.URL.Path == "/m/inventory" {
			a.mobileInventory(w, r)
			return
		}
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			http.NotFound(w, r)
			return
		}
		p := r.URL.Path
		switch {
		case p == "/inv":
			r2 := r.Clone(r.Context())
			r2.URL.Path = "/inv.html"
			serveStatic(w, r2)
			return
		case p == "/m/data":
			a.mobileData(w, r)
			return
		case p == "/" || p == "/m.html":
			r2 := r.Clone(r.Context())
			r2.URL.Path = "/m.html"
			serveStatic(w, r2)
			return
		case p == "/favicon.ico", strings.HasPrefix(p, "/js/"), strings.HasPrefix(p, "/css/"), strings.HasPrefix(p, "/img/"):
			serveStatic(w, r)
			return
		}
		http.NotFound(w, r)
	})
}

func (a *app) tooManyFails(ip string, add bool) bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.mobileFails == nil {
		a.mobileFails = map[string]*failBucket{}
	}
	now := time.Now()
	b := a.mobileFails[ip]
	if b == nil || now.After(b.reset) {
		b = &failBucket{reset: now.Add(time.Minute)}
		a.mobileFails[ip] = b
	}
	if add {
		b.n++
	}
	return b.n > 8
}

func (a *app) mobileData(w http.ResponseWriter, r *http.Request) {
	if !a.mobileAuth(w, r) {
		return
	}
	state, rev, total, err := a.readState()
	if err != nil {
		log.Printf("mobile data: %v", err)
		http.Error(w, "database read failed", http.StatusInternalServerError)
		return
	}
	if total == 0 {
		writeJSON(w, http.StatusOK, map[string]any{"data": nil, "rev": rev, "version": version})
		return
	}
	// Never send logins (hashes), nor the action log.
	var settings map[string]any
	if json.Unmarshal(state["settings"], &settings) == nil {
		delete(settings, "users")
		delete(settings, "adminHash")
		delete(settings, "adminSalt")
		if b, err := json.Marshal(settings); err == nil {
			state["settings"] = b
		}
	}
	state["audit"] = json.RawMessage("[]")
	writeJSON(w, http.StatusOK, map[string]any{"data": state, "rev": rev, "version": version})
}

// ---------------------------------------------------------------- updates

var setupNameRe = regexp.MustCompile(`^HookahPOS_Setup_(\d+\.\d+\.\d+)_x64\.exe$`)

func parseVersion(v string) ([3]int, bool) {
	var out [3]int
	parts := strings.Split(strings.TrimPrefix(strings.TrimSpace(v), "v"), ".")
	if len(parts) != 3 {
		return out, false
	}
	for i, p := range parts {
		n, err := strconv.Atoi(p)
		if err != nil || n < 0 {
			return out, false
		}
		out[i] = n
	}
	return out, true
}

// versionNewer reports whether candidate is a higher version than current.
// A development build ("dev") is older than everything.
func versionNewer(candidate, current string) bool {
	c, ok := parseVersion(candidate)
	if !ok {
		return false
	}
	cur, ok := parseVersion(current)
	if !ok {
		return true
	}
	for i := 0; i < 3; i++ {
		if c[i] != cur[i] {
			return c[i] > cur[i]
		}
	}
	return false
}

type ghAsset struct {
	Name string `json:"name"`
	Size int64  `json:"size"`
	URL  string `json:"browser_download_url"`
}
type ghRelease struct {
	Tag    string    `json:"tag_name"`
	Body   string    `json:"body"`
	Assets []ghAsset `json:"assets"`
}

// releaseAPI is a variable so tests can point it to a local server.
var releaseAPI = "https://api.github.com/repos/" + updateRepo + "/releases/latest"

var updateClient = &http.Client{Timeout: 30 * time.Second}

func ghGet(url string, v any) error {
	req, _ := http.NewRequest(http.MethodGet, url, nil)
	req.Header.Set("Accept", "application/vnd.github+json")
	req.Header.Set("User-Agent", "HookahPOS/"+version)
	resp, err := updateClient.Do(req)
	if err != nil {
		return fmt.Errorf("нет связи с GitHub: %w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusNotFound {
		return errors.New("релизов не найдено (репозиторий закрытый или релиз ещё не создан)")
	}
	if resp.StatusCode == http.StatusForbidden || resp.StatusCode == http.StatusTooManyRequests {
		return &ghDenied{status: resp.StatusCode, remaining: resp.Header.Get("X-RateLimit-Remaining"), reset: resp.Header.Get("X-RateLimit-Reset")}
	}
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("GitHub ответил %d", resp.StatusCode)
	}
	return json.NewDecoder(io.LimitReader(resp.Body, 4<<20)).Decode(v)
}

// ghDenied is GitHub's 403/429. Without a login GitHub allows only 60 API requests per hour per internet address, and many
// shops share one address (provider NAT, one router), so a 403 usually means "limit used up", not "no access".
type ghDenied struct {
	status           int
	remaining, reset string
}

func (e *ghDenied) Error() string {
	if e.remaining == "0" {
		if ts, err := strconv.ParseInt(e.reset, 10, 64); err == nil {
			return fmt.Sprintf("GitHub временно ограничил число запросов с вашего интернет-адреса (лимит 60 в час на адрес) — повторите после %s", time.Unix(ts, 0).Format("15:04"))
		}
		return "GitHub временно ограничил число запросов с вашего интернет-адреса — повторите через час"
	}
	return fmt.Sprintf("GitHub ответил %d: доступ к api.github.com закрыт (интернет-провайдер, антивирус, прокси или общий лимит запросов) — повторите позже", e.status)
}

// releasePage is the public page that redirects to the newest release; it has no API limit.
var releasePage = "https://github.com/" + updateRepo + "/releases/latest"

// latestTagFromWeb reads the newest release tag from the redirect of the public releases page (no API, no limit).
func latestTagFromWeb() (string, error) {
	c := &http.Client{Timeout: 15 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	req, _ := http.NewRequest(http.MethodGet, releasePage, nil)
	req.Header.Set("User-Agent", "HookahPOS/"+version)
	resp, err := c.Do(req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	loc := resp.Header.Get("Location")
	if i := strings.LastIndex(loc, "/tag/"); i >= 0 && resp.StatusCode/100 == 3 {
		return loc[i+5:], nil
	}
	return "", fmt.Errorf("страница релизов ответила %d", resp.StatusCode)
}

func fetchLatestRelease() (*ghRelease, error) {
	var rel ghRelease
	if err := ghGet(releaseAPI, &rel); err != nil {
		// API limit / blocked API: the public releases page and the download links still work and need no API
		var denied *ghDenied
		if errors.As(err, &denied) {
			if tag, werr := latestTagFromWeb(); werr == nil {
				v := strings.TrimPrefix(tag, "v")
				base := releaseDownloadBase + "/" + tag + "/"
				return &ghRelease{Tag: tag, Body: "", Assets: []ghAsset{
					{Name: "HookahPOS_Setup_" + v + "_x64.exe", URL: base + "HookahPOS_Setup_" + v + "_x64.exe"},
					{Name: "SHA256SUMS.txt", URL: base + "SHA256SUMS.txt"},
				}}, nil
			}
		}
		return nil, err
	}
	return &rel, nil
}

// releaseDownloadBase is where release files live; a variable so tests can point it to a local server.
var releaseDownloadBase = "https://github.com/" + updateRepo + "/releases/download"

// releasesAPI lists recent releases (newest first); a variable so tests can point it to a local server.
var releasesAPI = "https://api.github.com/repos/" + updateRepo + "/releases?per_page=30"

// minRollbackVersion is the oldest version the program may be rolled back to: earlier ones have no
// license check, so going back to them would switch the license off.
const minRollbackVersion = "1.5.0"

// rollbackAllowed: v is older than the running version, and not older than minRollbackVersion.
func rollbackAllowed(v string) bool {
	return versionNewer(version, v) && !versionNewer(minRollbackVersion, v)
}

func setupAsset(rel *ghRelease) (setup, sums *ghAsset) {
	for i := range rel.Assets {
		n := rel.Assets[i].Name
		if setupNameRe.MatchString(n) {
			setup = &rel.Assets[i]
		} else if n == "SHA256SUMS.txt" {
			sums = &rel.Assets[i]
		}
	}
	return
}

// updateReleasesHandler lists the older versions the program can be rolled back to.
func (a *app) updateReleasesHandler(w http.ResponseWriter, r *http.Request) {
	out := map[string]any{"current": version, "min": minRollbackVersion}
	var rels []ghRelease
	if err := ghGet(releasesAPI, &rels); err != nil {
		out["error"] = err.Error()
		writeJSON(w, http.StatusOK, out)
		return
	}
	list := []map[string]any{}
	for i := range rels {
		v := strings.TrimPrefix(rels[i].Tag, "v")
		if setup, _ := setupAsset(&rels[i]); setup == nil || !rollbackAllowed(v) {
			continue
		}
		notes := rels[i].Body
		if len(notes) > 600 {
			notes = notes[:600]
		}
		list = append(list, map[string]any{"version": v, "notes": notes})
	}
	out["versions"] = list
	writeJSON(w, http.StatusOK, out)
}

func (a *app) updateCheckHandler(w http.ResponseWriter, r *http.Request) {
	out := map[string]any{"current": version}
	rel, err := fetchLatestRelease()
	if err != nil {
		out["error"] = err.Error()
		writeJSON(w, http.StatusOK, out)
		return
	}
	latest := strings.TrimPrefix(rel.Tag, "v")
	out["latest"] = latest
	out["newer"] = versionNewer(latest, version)
	out["notes"] = rel.Body
	writeJSON(w, http.StatusOK, out)
}

func download(url string, limit int64) ([]byte, error) {
	req, _ := http.NewRequest(http.MethodGet, url, nil)
	req.Header.Set("User-Agent", "HookahPOS/"+version)
	client := &http.Client{Timeout: 10 * time.Minute}
	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("загрузка: ответ %d", resp.StatusCode)
	}
	data, err := io.ReadAll(io.LimitReader(resp.Body, limit+1))
	if err != nil {
		return nil, err
	}
	if int64(len(data)) > limit {
		return nil, errors.New("файл слишком большой")
	}
	return data, nil
}

func (a *app) updateInstallHandler(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Version string `json:"version"` // empty: update to the latest; set: roll back to that older version
	}
	if !readJSONBody(w, r, &req) {
		return
	}
	fail := func(status int, msg string) { writeJSON(w, status, map[string]any{"ok": false, "error": msg}) }
	rollback := strings.TrimSpace(req.Version) != ""
	var rel *ghRelease
	var target string
	if rollback {
		target = strings.TrimPrefix(strings.TrimSpace(req.Version), "v")
		if !rollbackAllowed(target) {
			fail(http.StatusConflict, "Откат на версию "+target+" невозможен (разрешены версии от "+minRollbackVersion+" и старее текущей "+version+")")
			return
		}
		var rels []ghRelease
		if err := ghGet(releasesAPI, &rels); err != nil {
			fail(http.StatusBadGateway, err.Error())
			return
		}
		for i := range rels {
			if strings.TrimPrefix(rels[i].Tag, "v") == target {
				rel = &rels[i]
			}
		}
		if rel == nil {
			fail(http.StatusBadGateway, "Версия "+target+" не найдена на GitHub")
			return
		}
	} else {
		var err error
		if rel, err = fetchLatestRelease(); err != nil {
			fail(http.StatusBadGateway, err.Error())
			return
		}
		target = strings.TrimPrefix(rel.Tag, "v")
		if !versionNewer(target, version) {
			fail(http.StatusConflict, "Уже установлена последняя версия ("+version+")")
			return
		}
	}
	setup, sums := setupAsset(rel)
	if setup == nil {
		fail(http.StatusBadGateway, "В релизе нет файла установщика")
		return
	}
	exe, err := download(setup.URL, 200<<20)
	if err != nil {
		fail(http.StatusBadGateway, err.Error())
		return
	}
	var sumText string
	if sums != nil {
		if b, err := download(sums.URL, 1<<20); err == nil {
			sumText = string(b)
		}
	}
	if err := a.launchInstaller(setup.Name, exe, sumText, rollback); err != nil {
		fail(http.StatusBadRequest, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "version": target})
	a.scheduleQuit()
}

// updateUploadHandler accepts the installer itself (HookahPOS_Setup_X_x64.exe) or the zip
// downloaded from GitHub Actions ("Artifacts"), which contains it with SHA256SUMS.txt.
func (a *app) updateUploadHandler(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	fail := func(status int, msg string) { writeJSON(w, status, map[string]any{"ok": false, "error": msg}) }
	r.Body = http.MaxBytesReader(w, r.Body, 250<<20)
	data, err := io.ReadAll(r.Body)
	if err != nil {
		fail(http.StatusBadRequest, "Файл не получен или слишком большой")
		return
	}
	name := filepath.Base(r.URL.Query().Get("name"))
	var sumText string
	if bytes.HasPrefix(data, []byte("PK")) {
		zr, err := zip.NewReader(bytes.NewReader(data), int64(len(data)))
		if err != nil {
			fail(http.StatusBadRequest, "Не удалось открыть zip-архив")
			return
		}
		var exe []byte
		for _, f := range zr.File {
			base := filepath.Base(f.Name)
			if !setupNameRe.MatchString(base) && base != "SHA256SUMS.txt" {
				continue
			}
			if f.UncompressedSize64 > 250<<20 {
				fail(http.StatusBadRequest, "Файл в архиве слишком большой")
				return
			}
			rc, err := f.Open()
			if err != nil {
				fail(http.StatusBadRequest, "Не удалось прочитать архив")
				return
			}
			b, err := io.ReadAll(io.LimitReader(rc, 250<<20))
			rc.Close()
			if err != nil {
				fail(http.StatusBadRequest, "Не удалось прочитать архив")
				return
			}
			if base == "SHA256SUMS.txt" {
				sumText = string(b)
			} else {
				name, exe = base, b
			}
		}
		if exe == nil {
			fail(http.StatusBadRequest, "В архиве нет файла HookahPOS_Setup_…_x64.exe")
			return
		}
		data = exe
	}
	if err := a.launchInstaller(name, data, sumText, r.URL.Query().Get("rollback") == "1"); err != nil {
		fail(http.StatusBadRequest, err.Error())
		return
	}
	m := setupNameRe.FindStringSubmatch(name)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "version": m[1]})
	a.scheduleQuit()
}

// launchInstaller validates the installer, stores it in a temporary folder and starts it.
func (a *app) launchInstaller(name string, exe []byte, sums string, rollback bool) error {
	m := setupNameRe.FindStringSubmatch(name)
	if m == nil {
		return errors.New("Это не установщик HookahPOS: имя файла должно быть HookahPOS_Setup_1.2.3_x64.exe")
	}
	if rollback {
		if !rollbackAllowed(m[1]) {
			return fmt.Errorf("Откат на версию %s невозможен: можно выбрать версию от %s и старее текущей (%s)", m[1], minRollbackVersion, version)
		}
	} else if !versionNewer(m[1], version) {
		return fmt.Errorf("Установлена версия %s — файл %s не новее. Обновление не нужно", version, m[1])
	}
	if len(exe) < 1<<20 || !bytes.HasPrefix(exe, []byte("MZ")) {
		return errors.New("Файл повреждён или не является установщиком Windows")
	}
	if sums != "" {
		sum := sha256.Sum256(exe)
		want := ""
		for _, line := range strings.Split(sums, "\n") {
			f := strings.Fields(line)
			if len(f) >= 2 && strings.TrimPrefix(f[1], "*") == name {
				want = strings.ToLower(f[0])
			}
		}
		if want != "" && want != hex.EncodeToString(sum[:]) {
			return errors.New("Контрольная сумма не совпала: файл повреждён при загрузке")
		}
	}
	// Make sure the newest data is safely on disk before the program is replaced.
	if err := a.backupIfDue(true); err != nil {
		log.Printf("backup before update: %v", err)
	}
	a.syncExtraBackup()
	dir := filepath.Join(os.TempDir(), "HookahPOS_update")
	_ = os.RemoveAll(dir)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	path := filepath.Join(dir, name)
	if err := os.WriteFile(path, exe, 0o700); err != nil {
		return err
	}
	log.Printf("starting installer %s", path)
	return runInstaller(path)
}

// scheduleQuit asks main() to exit shortly (after the HTTP answer went out) so the
// installer can replace HookahPOS.exe.
func (a *app) scheduleQuit() {
	if a.quit == nil {
		return
	}
	go func() {
		time.Sleep(1500 * time.Millisecond)
		select {
		case a.quit <- struct{}{}:
		default:
		}
	}()
}
