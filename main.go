package main

import (
	"context"
	"crypto/rand"
	"database/sql"
	"embed"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path"
	"path/filepath"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	_ "modernc.org/sqlite"
)

//go:embed web/*
var appFiles embed.FS

// version is injected by the build: -ldflags "-X main.version=1.10.0".
var version = "dev"

const (
	listenAddr = "127.0.0.1:17831"
	appURL     = "http://127.0.0.1:17831/"

	maxBodyBytes   = 32 << 20
	backupKeep     = 14
	backupInterval = 6 * time.Hour
	backupMinAge   = 20 * time.Hour

	defaultSettings = `{"rates":{"AZN":1,"USD":1.7,"EUR":1.85}}`
)

// Every collection is stored as one row per record: (id, sort_order, JSON payload).
//
//	adjustments — stock write-offs, inventory corrections, manual changes
//	shifts      — cash-register shifts (opening float, cash count, Z-report)
//	expenses    — cash taken out of / put into the till outside of sales
//	orders      — purchase orders to suppliers
//	audit       — who did what (price changes, discounts, deletions, logins)
//	costs       — shop running costs entered by the owner (rent, salaries, …), see web/js/pages/costs.js
var collections = []string{
	"products", "customers", "suppliers", "sales", "returns", "payments", "purchases",
	"adjustments", "shifts", "expenses", "orders", "audit", "costs",
}

// app owns the database and the folder where the database and its backups live.
type app struct {
	db  *sql.DB
	dir string

	// extras.go: settings kept outside the database, state of the extra backup folder,
	// the optional phone (LAN) server and the shutdown request used by the updater.
	mu           sync.Mutex
	cfg          config
	extra        extraStatus
	mobile       *http.Server
	mobileErr    string
	mobileTLS    *http.Server
	mobileTLSErr string
	mobileFails  map[string]*failBucket
	quit         chan struct{}

	// restart handling: boot identifies this process; clientSeen is set when a browser window talks to it
	boot       string
	clientSeen atomic.Int64

	// license.go
	lic *licenseMgr
	now func() time.Time // nil = time.Now (tests)
}

// dataDir returns %APPDATA%\HookahPOS (or HOOKAHPOS_DATA_DIR, used by tests).
func dataDir() (string, error) {
	dir := os.Getenv("HOOKAHPOS_DATA_DIR")
	if dir == "" {
		root, err := os.UserConfigDir()
		if err != nil {
			return "", err
		}
		dir = filepath.Join(root, "HookahPOS")
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return "", err
	}
	return dir, nil
}

// openStore opens (and creates, if needed) the SQLite database inside dir.
func openStore(dir string) (*sql.DB, error) {
	db, err := sql.Open("sqlite", filepath.Join(dir, "HookahPOS.db"))
	if err != nil {
		return nil, err
	}
	// One connection: the app is single-user, and this serialises all writes.
	db.SetMaxOpenConns(1)
	db.SetMaxIdleConns(1)
	db.SetConnMaxLifetime(0)

	fail := func(e error) (*sql.DB, error) {
		_ = db.Close()
		return nil, e
	}
	for _, pragma := range []string{
		`PRAGMA journal_mode=WAL`,
		`PRAGMA busy_timeout=5000`,
		`PRAGMA synchronous=FULL`,
		`PRAGMA foreign_keys=ON`,
		`PRAGMA temp_store=MEMORY`,
		`PRAGMA user_version=1`,
	} {
		if _, err = db.Exec(pragma); err != nil {
			return fail(fmt.Errorf("%s: %w", pragma, err))
		}
	}
	schema := []string{
		`CREATE TABLE IF NOT EXISTS app_settings (id INTEGER PRIMARY KEY CHECK(id=1), payload TEXT NOT NULL)`,
		`CREATE TABLE IF NOT EXISTS app_meta (key TEXT PRIMARY KEY, value INTEGER NOT NULL)`,
	}
	for _, table := range collections {
		schema = append(schema,
			`CREATE TABLE IF NOT EXISTS `+table+` (id TEXT PRIMARY KEY, sort_order INTEGER NOT NULL, payload TEXT NOT NULL)`,
			`CREATE INDEX IF NOT EXISTS idx_`+table+`_sort ON `+table+`(sort_order)`,
		)
	}
	for _, statement := range schema {
		if _, err = db.Exec(statement); err != nil {
			return fail(err)
		}
	}
	var integrity string
	if err = db.QueryRow(`PRAGMA quick_check`).Scan(&integrity); err != nil {
		return fail(err)
	}
	if integrity != "ok" {
		return fail(errors.New("SQLite integrity check failed: " + integrity))
	}
	if err = db.Ping(); err != nil {
		return fail(err)
	}
	return db, nil
}

// ---------------------------------------------------------------- HTTP API

type storedRow struct {
	ID string `json:"id"`
}

type stateResponse struct {
	Data map[string]json.RawMessage `json:"data"`
	Rev  int64                      `json:"rev"`
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	payload, err := json.Marshal(v)
	if err != nil {
		http.Error(w, "encode failed", http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_, _ = w.Write(payload)
}

// currentRev returns the revision counter. It increases on every successful save,
// so a second (stale) window can never silently overwrite newer data.
func currentRev(q interface {
	QueryRow(query string, args ...any) *sql.Row
}) (int64, error) {
	var rev int64
	err := q.QueryRow(`SELECT value FROM app_meta WHERE key='rev'`).Scan(&rev)
	if errors.Is(err, sql.ErrNoRows) {
		return 0, nil
	}
	return rev, err
}

// readState reads every table in one transaction (a consistent snapshot).
// total==0 means "empty database / first launch".
func (a *app) readState() (state map[string]json.RawMessage, rev int64, total int, err error) {
	tx, err := a.db.Begin()
	if err != nil {
		return nil, 0, 0, err
	}
	defer tx.Rollback()

	// Scan into a string: modernc SQLite returns TEXT as string, which database/sql
	// cannot store into json.RawMessage directly.
	var settingsRaw string
	err = tx.QueryRow(`SELECT payload FROM app_settings WHERE id=1`).Scan(&settingsRaw)
	hasSettings := err == nil
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return nil, 0, 0, err
	}
	settings := json.RawMessage(defaultSettings)
	if hasSettings && json.Valid([]byte(settingsRaw)) {
		settings = json.RawMessage(settingsRaw)
	}
	state = map[string]json.RawMessage{"settings": settings}
	if hasSettings {
		total++
	}
	for _, table := range collections {
		rows, qerr := tx.Query(`SELECT payload FROM ` + table + ` ORDER BY sort_order`)
		if qerr != nil {
			return nil, 0, 0, qerr
		}
		values := make([]json.RawMessage, 0)
		for rows.Next() {
			var raw string
			if serr := rows.Scan(&raw); serr != nil {
				rows.Close()
				return nil, 0, 0, serr
			}
			values = append(values, json.RawMessage(raw))
		}
		if rerr := rows.Err(); rerr != nil {
			rows.Close()
			return nil, 0, 0, rerr
		}
		rows.Close()
		encoded, merr := json.Marshal(values)
		if merr != nil {
			return nil, 0, 0, merr
		}
		state[table] = encoded
		total += len(values)
	}
	rev, err = currentRev(tx)
	if err != nil {
		return nil, 0, 0, err
	}
	return state, rev, total, nil
}

func (a *app) getState(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	state, rev, total, err := a.readState()
	if err != nil {
		log.Printf("getState: %v", err)
		http.Error(w, "database read failed", http.StatusInternalServerError)
		return
	}
	// An empty database (no settings row, no records) means "first launch":
	// the page then migrates data from the old browser storage.
	if total == 0 {
		writeJSON(w, http.StatusOK, stateResponse{Data: nil, Rev: rev})
		return
	}
	writeJSON(w, http.StatusOK, stateResponse{Data: state, Rev: rev})
}

func (a *app) saveState(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	clientRev, err := strconv.ParseInt(strings.TrimSpace(r.Header.Get("X-Rev")), 10, 64)
	if err != nil {
		http.Error(w, "missing or invalid X-Rev header", http.StatusBadRequest)
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, maxBodyBytes)
	body, err := io.ReadAll(r.Body)
	if err != nil {
		http.Error(w, "request too large or unreadable", http.StatusRequestEntityTooLarge)
		return
	}
	var state map[string]json.RawMessage
	if err := json.Unmarshal(body, &state); err != nil || state == nil {
		http.Error(w, "invalid database payload", http.StatusBadRequest)
		return
	}
	settings := state["settings"]
	if len(settings) == 0 || !json.Valid(settings) {
		settings = json.RawMessage(`{}`)
	}
	parsed := make(map[string][]json.RawMessage, len(collections))
	for _, table := range collections {
		raw := state[table]
		if len(raw) == 0 || string(raw) == "null" {
			parsed[table] = []json.RawMessage{}
			continue
		}
		var rows []json.RawMessage
		if err := json.Unmarshal(raw, &rows); err != nil {
			http.Error(w, "invalid collection: "+table, http.StatusBadRequest)
			return
		}
		for _, item := range rows {
			var row storedRow
			if err := json.Unmarshal(item, &row); err != nil || strings.TrimSpace(row.ID) == "" {
				http.Error(w, "record without id in "+table, http.StatusBadRequest)
				return
			}
		}
		parsed[table] = rows
	}

	tx, err := a.db.Begin()
	if err != nil {
		http.Error(w, "database unavailable", http.StatusInternalServerError)
		return
	}
	committed := false
	defer func() {
		if !committed {
			_ = tx.Rollback()
		}
	}()
	fail := func(e error) {
		log.Printf("SQLite transaction: %v", e)
		http.Error(w, "database write failed", http.StatusInternalServerError)
	}

	rev, err := currentRev(tx)
	if err != nil {
		fail(err)
		return
	}
	if rev != clientRev {
		writeJSON(w, http.StatusConflict, map[string]any{"error": "conflict", "rev": rev})
		return
	}
	if _, err = tx.Exec(`INSERT INTO app_settings(id,payload) VALUES(1,?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload`, string(settings)); err != nil {
		fail(err)
		return
	}
	for _, table := range collections {
		if _, err = tx.Exec(`DELETE FROM ` + table); err != nil {
			fail(err)
			return
		}
		stmt, e := tx.Prepare(`INSERT OR REPLACE INTO ` + table + `(id,sort_order,payload) VALUES(?,?,?)`)
		if e != nil {
			fail(e)
			return
		}
		for i, raw := range parsed[table] {
			var row storedRow
			_ = json.Unmarshal(raw, &row)
			if _, e = stmt.Exec(row.ID, i, string(raw)); e != nil {
				stmt.Close()
				fail(e)
				return
			}
		}
		if e = stmt.Close(); e != nil {
			fail(e)
			return
		}
	}
	newRev := rev + 1
	if _, err = tx.Exec(`INSERT INTO app_meta(key,value) VALUES('rev',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`, newRev); err != nil {
		fail(err)
		return
	}
	if err = tx.Commit(); err != nil {
		fail(err)
		return
	}
	committed = true
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "rev": newRev})
}

// ---------------------------------------------------------------- web server

var contentTypes = map[string]string{
	".html":        "text/html; charset=utf-8",
	".js":          "text/javascript; charset=utf-8",
	".mjs":         "text/javascript; charset=utf-8",
	".css":         "text/css; charset=utf-8",
	".csv":         "text/csv; charset=utf-8",
	".json":        "application/json; charset=utf-8",
	".webmanifest": "application/manifest+json; charset=utf-8",
	".svg":         "image/svg+xml",
	".png":         "image/png",
	".jpg":         "image/jpeg",
	".ico":         "image/x-icon",
	".woff2":       "font/woff2",
	".txt":         "text/plain; charset=utf-8",
}

// serveStatic serves any file embedded under web/. The content types are fixed here
// because Go would otherwise ask the Windows registry, which can say text/plain for .js.
func serveStatic(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		http.NotFound(w, r)
		return
	}
	p := r.URL.Path
	switch p {
	case "/":
		p = "/HookahPOS.html"
	case "/favicon.ico":
		p = "/HookahPOS_Icon.ico"
	}
	if path.Clean(p) != p || strings.Contains(p, "\\") {
		http.NotFound(w, r)
		return
	}
	name := strings.TrimPrefix(p, "/")
	if name == "" || strings.HasPrefix(path.Base(name), ".") {
		http.NotFound(w, r)
		return
	}
	data, err := appFiles.ReadFile("web/" + name)
	if err != nil {
		http.NotFound(w, r)
		return
	}
	ctype, ok := contentTypes[strings.ToLower(path.Ext(name))]
	if !ok {
		ctype = "application/octet-stream"
	}
	w.Header().Set("Content-Type", ctype)
	w.Header().Set("Content-Length", strconv.Itoa(len(data)))
	if r.Method == http.MethodHead {
		return
	}
	_, _ = w.Write(data)
}

func allowedHost(host string) bool {
	return host == listenAddr || host == "localhost:17831"
}

func allowedOrigin(origin string) bool {
	return origin == "http://127.0.0.1:17831" || origin == "http://localhost:17831"
}

// guard protects the local API from other websites opened in the same browser
// (cross-site writes, DNS rebinding) and from stray non-JSON posts.
func guard(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !allowedHost(r.Host) {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		if origin := r.Header.Get("Origin"); origin != "" && !allowedOrigin(origin) {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("X-Frame-Options", "DENY")
		w.Header().Set("Cache-Control", "no-store")
		if strings.HasPrefix(r.URL.Path, "/api/") {
			if site := r.Header.Get("Sec-Fetch-Site"); site != "" && site != "same-origin" && site != "none" {
				http.Error(w, "forbidden", http.StatusForbidden)
				return
			}
			if r.Method == http.MethodPost && r.URL.Path != "/api/update/upload" && !strings.HasPrefix(strings.ToLower(r.Header.Get("Content-Type")), "application/json") {
				http.Error(w, "unsupported media type", http.StatusUnsupportedMediaType)
				return
			}
		}
		next.ServeHTTP(w, r)
	})
}

func (a *app) handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("/api/state", func(w http.ResponseWriter, r *http.Request) {
		switch r.Method {
		case http.MethodGet:
			a.getState(w, r)
		case http.MethodPost:
			a.saveState(w, r)
		default:
			w.Header().Set("Allow", "GET, POST")
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		}
	})
	mux.HandleFunc("/api/sync", a.syncState)
	mux.HandleFunc("/api/backups", a.backupsHandler)
	mux.HandleFunc("/api/backups/restore", a.restoreHandler)
	mux.HandleFunc("/api/info", a.infoHandler)
	a.extraRoutes(mux)
	mux.HandleFunc("/api/license", a.licenseHandler)
	mux.HandleFunc("/api/license/activate", a.licenseActivateHandler)
	mux.HandleFunc("/", serveStatic)
	return guard(a.licenseGate(mux))
}

// ---------------------------------------------------------------- backups

func (a *app) backupDir() string { return filepath.Join(a.dir, "backups") }

func (a *app) hasData() (bool, error) {
	query := `SELECT (SELECT COUNT(*) FROM app_settings)`
	for _, table := range collections {
		query += ` + (SELECT COUNT(*) FROM ` + table + `)`
	}
	var n int64
	if err := a.db.QueryRow(query).Scan(&n); err != nil {
		return false, err
	}
	return n > 0, nil
}

// backupIfDue writes a consistent copy of the database (VACUUM INTO) into
// %APPDATA%\HookahPOS\backups when the newest copy is older than backupMinAge,
// then keeps only the newest backupKeep copies.
func (a *app) backupIfDue(force bool) error {
	has, err := a.hasData()
	if err != nil || !has {
		return err
	}
	dir := a.backupDir()
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		return err
	}
	var names []string
	var newest time.Time
	for _, e := range entries {
		name := e.Name()
		if strings.HasSuffix(name, ".tmp") {
			_ = os.Remove(filepath.Join(dir, name)) // leftover of an interrupted backup
			continue
		}
		if e.IsDir() || !strings.HasPrefix(name, "HookahPOS_") || !strings.HasSuffix(name, ".db") {
			continue
		}
		names = append(names, name)
		if info, err := e.Info(); err == nil && info.ModTime().After(newest) {
			newest = info.ModTime()
		}
	}
	if !force && !newest.IsZero() && time.Since(newest) < backupMinAge {
		return nil
	}
	// Never overwrite an existing copy: two backups within one second get distinct names.
	stamp := time.Now()
	final := filepath.Join(dir, "HookahPOS_"+stamp.Format("20060102_150405")+".db")
	for {
		if _, statErr := os.Stat(final); statErr != nil {
			break
		}
		stamp = stamp.Add(time.Second)
		final = filepath.Join(dir, "HookahPOS_"+stamp.Format("20060102_150405")+".db")
	}
	tmp := final + ".tmp"
	_ = os.Remove(tmp)
	if _, err := a.db.Exec(`VACUUM INTO ?`, tmp); err != nil {
		return fmt.Errorf("backup: %w", err)
	}
	if err := os.Rename(tmp, final); err != nil {
		return err
	}
	if base := filepath.Base(final); !contains(names, base) {
		names = append(names, base)
	}
	sort.Strings(names)
	for len(names) > backupKeep {
		_ = os.Remove(filepath.Join(dir, names[0]))
		names = names[1:]
	}
	return nil
}

func contains(list []string, item string) bool {
	for _, x := range list {
		if x == item {
			return true
		}
	}
	return false
}

func (a *app) backupLoop(ctx context.Context) {
	run := func() {
		if err := a.backupIfDue(false); err != nil {
			log.Printf("auto-backup failed: %v", err)
		}
		a.syncExtraBackup()
	}
	run()
	ticker := time.NewTicker(backupInterval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			run()
		}
	}
}

// ---------------------------------------------------------------- startup

func setupLog(dir string) {
	path := filepath.Join(dir, "HookahPOS.log")
	if info, err := os.Stat(path); err == nil && info.Size() > 1<<20 {
		_ = os.Remove(path + ".old")
		_ = os.Rename(path, path+".old")
	}
	if f, err := os.OpenFile(path, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600); err == nil {
		log.SetOutput(f)
	}
	log.SetFlags(log.LstdFlags)
}

func fatal(text string) {
	log.Print(text)
	showError("HookahPOS", text)
	os.Exit(1)
}

func newBootID() string {
	b := make([]byte, 8)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

func main() {
	if runtime.GOOS != "windows" {
		log.Fatal("HookahPOS desktop build is intended for Windows")
	}
	dir, err := dataDir()
	if err != nil {
		fatal("Не удалось создать папку данных HookahPOS:\n" + err.Error())
	}
	setupLog(dir)

	// After an update/reinstall the installer starts us with --restarted: the old window (if it is still
	// open) reloads itself onto the new version, so a second window must not be opened next to it.
	restarted := false
	for _, arg := range os.Args[1:] {
		if arg == "--restarted" {
			restarted = true
		}
	}

	// Check the port first: if HookahPOS is already running, just open its window.
	ln, err := net.Listen("tcp", listenAddr)
	if err != nil {
		if !restarted {
			openBrowser(appURL)
		}
		time.Sleep(500 * time.Millisecond)
		return
	}
	db, err := openStore(dir)
	if err != nil {
		_ = ln.Close()
		fatal("Не удалось открыть базу данных HookahPOS.\n\nПапка: " + dir +
			"\nПоследние копии лежат в подпапке backups.\n\nОшибка: " + err.Error())
	}
	a := &app{db: db, dir: dir, quit: make(chan struct{}, 1), boot: newBootID()}
	a.lic = newLicenseMgr(dir, os.Getenv("HOOKAHPOS_DATA_DIR") == "", time.Now())
	a.loadConfig()
	a.applyMobile()
	log.Printf("HookahPOS %s started, data: %s", version, dir)

	ctx, cancel := context.WithCancel(context.Background())
	go a.backupLoop(ctx)

	server := &http.Server{
		Handler:           a.handler(),
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       60 * time.Second,
		WriteTimeout:      60 * time.Second,
		IdleTimeout:       120 * time.Second,
	}
	go func() {
		if e := server.Serve(ln); e != nil && !errors.Is(e, http.ErrServerClosed) {
			log.Printf("HTTP server: %v", e)
		}
	}()
	if restarted {
		go func() {
			// Give an already open window time to reconnect; open a new one only if nobody does.
			for deadline := time.Now().Add(15 * time.Second); time.Now().Before(deadline); time.Sleep(250 * time.Millisecond) {
				if a.clientSeen.Load() > 0 {
					return
				}
			}
			openBrowser(appURL)
		}()
	} else {
		openBrowser(appURL)
	}

	stop := make(chan os.Signal, 1)
	signal.Notify(stop, os.Interrupt, syscall.SIGTERM)
	select {
	case <-stop:
	case <-a.quit: // asked to exit by the updater
	}
	cancel()
	a.stopMobile()
	shutdownCtx, done := context.WithTimeout(context.Background(), 5*time.Second)
	defer done()
	_ = server.Shutdown(shutdownCtx)
	_ = db.Close()
}
