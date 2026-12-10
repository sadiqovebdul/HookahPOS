package main

import (
	"archive/zip"
	"crypto/sha256"
	"crypto/tls"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

func init() {
	// Tests must never start a real installer.
	runInstaller = func(path string) error { return nil }
}

func newTestApp(t *testing.T) (*app, http.Handler) {
	t.Helper()
	dir := t.TempDir()
	db, err := openStore(dir)
	if err != nil {
		t.Fatalf("openStore: %v", err)
	}
	t.Cleanup(func() { _ = db.Close() })
	a := &app{db: db, dir: dir}
	a.lic = newLicenseMgr(dir, false, time.Now())
	return a, a.handler()
}

func do(h http.Handler, method, path, body string, headers map[string]string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(method, "http://"+listenAddr+path, strings.NewReader(body))
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}

func post(h http.Handler, rev int64, body string) *httptest.ResponseRecorder {
	return do(h, http.MethodPost, "/api/state", body, map[string]string{
		"Content-Type": "application/json",
		"X-Rev":        strconv.FormatInt(rev, 10),
	})
}

type state struct {
	Data map[string]json.RawMessage `json:"data"`
	Rev  int64                      `json:"rev"`
}

func get(t *testing.T, h http.Handler) state {
	t.Helper()
	rec := do(h, http.MethodGet, "/api/state", "", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /api/state: %d %s", rec.Code, rec.Body.String())
	}
	var s state
	if err := json.Unmarshal(rec.Body.Bytes(), &s); err != nil {
		t.Fatalf("bad JSON: %v: %s", err, rec.Body.String())
	}
	return s
}

const sample = `{
  "settings": {"rates":{"AZN":1,"USD":1.7},"adminHash":"abc"},
  "products": [{"id":"p1","name":"Кальян классик","price":12.5,"stock":3},{"id":"p2","name":"Уголь","price":4,"stock":10}],
  "customers": [{"id":"c1","name":"Əli Məmmədov"}],
  "sales": [{"id":"s1","number":1,"totalAzn":29}]
}`

func TestEmptyDatabaseReturnsNull(t *testing.T) {
	_, h := newTestApp(t)
	s := get(t, h)
	if s.Data != nil || s.Rev != 0 {
		t.Fatalf("empty DB must return data=null rev=0, got %+v", s)
	}
}

// Regression test: reading settings back used to fail with a 500 error.
func TestSaveThenLoadRoundTrip(t *testing.T) {
	_, h := newTestApp(t)
	if rec := post(h, 0, sample); rec.Code != http.StatusOK {
		t.Fatalf("save: %d %s", rec.Code, rec.Body.String())
	}
	s := get(t, h)
	if s.Rev != 1 {
		t.Fatalf("rev = %d, want 1", s.Rev)
	}
	var products []map[string]any
	if err := json.Unmarshal(s.Data["products"], &products); err != nil || len(products) != 2 {
		t.Fatalf("products: %v %s", err, s.Data["products"])
	}
	if products[0]["id"] != "p1" || products[0]["name"] != "Кальян классик" || products[1]["id"] != "p2" {
		t.Fatalf("order or content lost: %v", products)
	}
	var settings map[string]any
	if err := json.Unmarshal(s.Data["settings"], &settings); err != nil || settings["adminHash"] != "abc" {
		t.Fatalf("settings lost: %v %s", err, s.Data["settings"])
	}
	for _, table := range collections {
		if _, ok := s.Data[table]; !ok {
			t.Fatalf("collection %s missing in response", table)
		}
	}
}

func TestSaveReplacesData(t *testing.T) {
	_, h := newTestApp(t)
	post(h, 0, sample)
	rec := post(h, 1, `{"settings":{},"products":[{"id":"p9","name":"Новый"}]}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("second save: %d %s", rec.Code, rec.Body.String())
	}
	s := get(t, h)
	var products []map[string]any
	_ = json.Unmarshal(s.Data["products"], &products)
	if len(products) != 1 || products[0]["id"] != "p9" {
		t.Fatalf("old rows must be replaced, got %v", products)
	}
	var sales []any
	_ = json.Unmarshal(s.Data["sales"], &sales)
	if len(sales) != 0 {
		t.Fatalf("sales must be empty, got %v", sales)
	}
	if s.Rev != 2 {
		t.Fatalf("rev = %d, want 2", s.Rev)
	}
}

func TestStaleRevisionIsRejected(t *testing.T) {
	_, h := newTestApp(t)
	post(h, 0, sample)
	rec := post(h, 0, `{"settings":{},"products":[]}`) // second window with an old revision
	if rec.Code != http.StatusConflict {
		t.Fatalf("stale write: got %d, want 409", rec.Code)
	}
	var products []any
	_ = json.Unmarshal(get(t, h).Data["products"], &products)
	if len(products) != 2 {
		t.Fatalf("stale write must not change data, got %v", products)
	}
}

func TestInvalidPayloadChangesNothing(t *testing.T) {
	_, h := newTestApp(t)
	post(h, 0, sample)
	cases := map[string]string{
		"not json":       `{{{`,
		"record no id":   `{"settings":{},"products":[{"name":"без id"}]}`,
		"bad collection": `{"settings":{},"products":"oops"}`,
	}
	for name, body := range cases {
		if rec := post(h, 1, body); rec.Code != http.StatusBadRequest {
			t.Errorf("%s: got %d, want 400", name, rec.Code)
		}
	}
	if s := get(t, h); s.Rev != 1 {
		t.Fatalf("rev changed after rejected writes: %d", s.Rev)
	}
}

func TestMissingRevHeader(t *testing.T) {
	_, h := newTestApp(t)
	rec := do(h, http.MethodPost, "/api/state", sample, map[string]string{"Content-Type": "application/json"})
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("got %d, want 400", rec.Code)
	}
}

func TestGuardRejectsForeignRequests(t *testing.T) {
	_, h := newTestApp(t)
	hdr := func(k, v string) map[string]string {
		return map[string]string{"Content-Type": "application/json", "X-Rev": "0", k: v}
	}
	if rec := do(h, http.MethodPost, "/api/state", sample, hdr("Origin", "https://evil.example")); rec.Code != http.StatusForbidden {
		t.Errorf("foreign Origin: got %d, want 403", rec.Code)
	}
	if rec := do(h, http.MethodPost, "/api/state", sample, hdr("Sec-Fetch-Site", "cross-site")); rec.Code != http.StatusForbidden {
		t.Errorf("cross-site: got %d, want 403", rec.Code)
	}
	// A "simple" cross-site form post (text/plain) must not be accepted.
	rec := do(h, http.MethodPost, "/api/state", sample, map[string]string{"Content-Type": "text/plain", "X-Rev": "0"})
	if rec.Code != http.StatusUnsupportedMediaType {
		t.Errorf("text/plain: got %d, want 415", rec.Code)
	}
	// DNS rebinding: the Host header is not ours.
	req := httptest.NewRequest(http.MethodGet, "http://evil.example:17831/api/state", nil)
	w := httptest.NewRecorder()
	h.ServeHTTP(w, req)
	if w.Code != http.StatusForbidden {
		t.Errorf("foreign Host: got %d, want 403", w.Code)
	}
	if s := get(t, h); s.Data != nil {
		t.Fatalf("rejected requests must not write anything: %+v", s)
	}
	// Same-origin requests from the app itself are fine.
	ok := do(h, http.MethodPost, "/api/state", sample, map[string]string{
		"Content-Type": "application/json; charset=utf-8", "X-Rev": "0",
		"Origin": "http://127.0.0.1:17831", "Sec-Fetch-Site": "same-origin",
	})
	if ok.Code != http.StatusOK {
		t.Fatalf("same-origin save: %d %s", ok.Code, ok.Body.String())
	}
}

func TestStaticFiles(t *testing.T) {
	_, h := newTestApp(t)
	rec := do(h, http.MethodGet, "/", "", nil)
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), "Hookah POS") {
		t.Fatalf("index: %d", rec.Code)
	}
	if ct := rec.Header().Get("Content-Type"); !strings.HasPrefix(ct, "text/html") {
		t.Fatalf("content type: %s", ct)
	}
	csv := do(h, http.MethodGet, "/"+url.PathEscape("Товары_шаблон.csv"), "", nil)
	if csv.Code != http.StatusOK || !strings.Contains(csv.Body.String(), "Название") {
		t.Fatalf("csv template: %d", csv.Code)
	}
	if ico := do(h, http.MethodGet, "/HookahPOS_Icon.ico", "", nil); ico.Code != http.StatusOK || ico.Body.Len() < 100 {
		t.Fatalf("icon: %d", ico.Code)
	}
	if nf := do(h, http.MethodGet, "/main.go", "", nil); nf.Code != http.StatusNotFound {
		t.Fatalf("unexpected file served: %d", nf.Code)
	}
}

func TestBackupCreatesRestorableCopyAndPrunes(t *testing.T) {
	a, h := newTestApp(t)

	// An empty database is not worth a backup.
	if err := a.backupIfDue(true); err != nil {
		t.Fatalf("backup of empty DB: %v", err)
	}
	if entries, _ := os.ReadDir(a.backupDir()); len(entries) != 0 {
		t.Fatalf("empty DB must not produce backups")
	}

	post(h, 0, sample)
	if err := a.backupIfDue(true); err != nil {
		t.Fatalf("backup: %v", err)
	}
	files, _ := filepath.Glob(filepath.Join(a.backupDir(), "HookahPOS_*.db"))
	if len(files) != 1 {
		t.Fatalf("want 1 backup, got %v", files)
	}
	// Not due again right away.
	if err := a.backupIfDue(false); err != nil {
		t.Fatal(err)
	}
	if again, _ := filepath.Glob(filepath.Join(a.backupDir(), "HookahPOS_*.db")); len(again) != 1 {
		t.Fatalf("backup must not repeat within the interval: %v", again)
	}

	// The copy must be a complete, openable database.
	copyDir := t.TempDir()
	data, err := os.ReadFile(files[0])
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(copyDir, "HookahPOS.db"), data, 0o600); err != nil {
		t.Fatal(err)
	}
	restored, err := openStore(copyDir)
	if err != nil {
		t.Fatalf("open backup copy: %v", err)
	}
	defer restored.Close()
	var n int
	if err := restored.QueryRow(`SELECT COUNT(*) FROM products`).Scan(&n); err != nil || n != 2 {
		t.Fatalf("backup content: n=%d err=%v", n, err)
	}

	// Pruning keeps only the newest backupKeep files.
	for i := 0; i < backupKeep+3; i++ {
		name := filepath.Join(a.backupDir(), fmt.Sprintf("HookahPOS_20000101_%06d.db", i))
		_ = os.WriteFile(name, []byte("x"), 0o600)
	}
	if err := a.backupIfDue(true); err != nil {
		t.Fatal(err)
	}
	left, _ := filepath.Glob(filepath.Join(a.backupDir(), "HookahPOS_*.db"))
	if len(left) != backupKeep {
		t.Fatalf("after pruning want %d backups, got %d", backupKeep, len(left))
	}
}

func syncReq(h http.Handler, rev int64, body string) *httptest.ResponseRecorder {
	return do(h, http.MethodPost, "/api/sync", body, map[string]string{
		"Content-Type": "application/json",
		"X-Rev":        strconv.FormatInt(rev, 10),
	})
}

func TestIncrementalSync(t *testing.T) {
	_, h := newTestApp(t)
	post(h, 0, sample)

	// Add a product, change another, delete the customer, write a shift — one request.
	rec := syncReq(h, 1, `{
	  "upsert": {
	    "products": [{"id":"p3","name":"Уголь кокосовый"},{"id":"p1","name":"Кальян классик 2","price":15}],
	    "shifts": [{"id":"sh1","openedAt":"2026-01-01T10:00:00Z","float":50}]
	  },
	  "delete": {"customers": ["c1"]}
	}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("sync: %d %s", rec.Code, rec.Body.String())
	}
	s := get(t, h)
	if s.Rev != 2 {
		t.Fatalf("rev = %d, want 2", s.Rev)
	}
	var products []map[string]any
	_ = json.Unmarshal(s.Data["products"], &products)
	if len(products) != 3 {
		t.Fatalf("want 3 products, got %v", products)
	}
	// order is stable: p1 keeps its position, the new one is appended
	if products[0]["id"] != "p1" || products[0]["name"] != "Кальян классик 2" || products[2]["id"] != "p3" {
		t.Fatalf("order/content wrong: %v", products)
	}
	var customers, shifts []any
	_ = json.Unmarshal(s.Data["customers"], &customers)
	_ = json.Unmarshal(s.Data["shifts"], &shifts)
	if len(customers) != 0 || len(shifts) != 1 {
		t.Fatalf("customers=%v shifts=%v", customers, shifts)
	}
	// untouched data survives
	var sales []any
	_ = json.Unmarshal(s.Data["sales"], &sales)
	if len(sales) != 1 {
		t.Fatalf("sales must survive an incremental sync: %v", sales)
	}
}

func TestSyncConflictAndValidation(t *testing.T) {
	_, h := newTestApp(t)
	post(h, 0, sample)
	if rec := syncReq(h, 0, `{"upsert":{"products":[{"id":"x"}]}}`); rec.Code != http.StatusConflict {
		t.Fatalf("stale sync: got %d, want 409", rec.Code)
	}
	bad := map[string]string{
		"unknown table":   `{"upsert":{"users; DROP TABLE products":[{"id":"x"}]}}`,
		"unknown delete":  `{"delete":{"sqlite_master":["x"]}}`,
		"no id":           `{"upsert":{"products":[{"name":"n"}]}}`,
		"empty delete id": `{"delete":{"products":[""]}}`,
		"not json":        `{{`,
		"bad settings":    `{"settings":"x"}`,
	}
	for name, body := range bad {
		if code := syncReq(h, 1, body).Code; code != http.StatusBadRequest {
			t.Errorf("%s: got %d, want 400", name, code)
		}
	}
	if s := get(t, h); s.Rev != 1 {
		t.Fatalf("rev changed after rejected syncs: %d", s.Rev)
	}
	if rec := do(h, http.MethodPost, "/api/sync", `{}`, map[string]string{"Content-Type": "application/json"}); rec.Code != http.StatusBadRequest {
		t.Fatalf("missing rev: %d", rec.Code)
	}
}

func TestSyncSettingsAndNewCollections(t *testing.T) {
	_, h := newTestApp(t)
	rec := syncReq(h, 0, `{"settings":{"storeName":"Дым"},"upsert":{"audit":[{"id":"a1","what":"login"}],"expenses":[{"id":"e1","amount":5}],"adjustments":[{"id":"j1","qty":-1}],"orders":[{"id":"o1"}]}}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("first sync on an empty DB: %d %s", rec.Code, rec.Body.String())
	}
	s := get(t, h)
	var settings map[string]any
	_ = json.Unmarshal(s.Data["settings"], &settings)
	if settings["storeName"] != "Дым" {
		t.Fatalf("settings: %v", settings)
	}
	for _, name := range []string{"audit", "expenses", "adjustments", "orders"} {
		var rows []any
		_ = json.Unmarshal(s.Data[name], &rows)
		if len(rows) != 1 {
			t.Errorf("%s: %v", name, rows)
		}
	}
}

func TestBackupListCreateRestore(t *testing.T) {
	a, h := newTestApp(t)
	post(h, 0, sample)

	rec := do(h, http.MethodPost, "/api/backups", `{}`, map[string]string{"Content-Type": "application/json"})
	if rec.Code != http.StatusOK {
		t.Fatalf("create backup: %d %s", rec.Code, rec.Body.String())
	}
	var created struct {
		Backups []backupInfo `json:"backups"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &created)
	if len(created.Backups) != 1 {
		t.Fatalf("backups after create: %+v", created.Backups)
	}
	name := created.Backups[0].Name

	// Change data after the backup, then restore.
	syncReq(h, 1, `{"upsert":{"products":[{"id":"zz","name":"Лишний"}]},"delete":{"sales":["s1"]}}`)
	rec = do(h, http.MethodPost, "/api/backups/restore", `{"name":"`+name+`"}`, map[string]string{"Content-Type": "application/json"})
	if rec.Code != http.StatusOK {
		t.Fatalf("restore: %d %s", rec.Code, rec.Body.String())
	}
	s := get(t, h)
	var products, sales []map[string]any
	_ = json.Unmarshal(s.Data["products"], &products)
	_ = json.Unmarshal(s.Data["sales"], &sales)
	if len(products) != 2 || len(sales) != 1 {
		t.Fatalf("restore did not bring back the data: products=%v sales=%v", products, sales)
	}
	if s.Rev <= 2 {
		t.Fatalf("restore must bump the revision (was %d) so other windows reload", s.Rev)
	}
	// A safety copy of the pre-restore state was taken.
	if list, _ := a.listBackups(); len(list) < 1 {
		t.Fatalf("no safety backup: %v", list)
	}
	// The restore left a working database: writes still work with the new rev.
	if rec := syncReq(h, s.Rev, `{"upsert":{"products":[{"id":"after","name":"Ok"}]}}`); rec.Code != http.StatusOK {
		t.Fatalf("write after restore: %d %s", rec.Code, rec.Body.String())
	}

	// Path traversal and junk names are refused.
	for _, bad := range []string{`../HookahPOS.db`, `HookahPOS_1.db`, `..\\x.db`, `HookahPOS_20000101_000000.db`} {
		rec := do(h, http.MethodPost, "/api/backups/restore", `{"name":"`+bad+`"}`, map[string]string{"Content-Type": "application/json"})
		if rec.Code == http.StatusOK {
			t.Errorf("restore of %q must fail", bad)
		}
	}
}

func TestInfoAndStaticTree(t *testing.T) {
	_, h := newTestApp(t)
	rec := do(h, http.MethodGet, "/api/info", "", nil)
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"version"`) {
		t.Fatalf("info: %d %s", rec.Code, rec.Body.String())
	}
	for _, bad := range []string{"/web/HookahPOS.html", "/../main.go", "/.git", "//etc/passwd", "/js/"} {
		if rec := do(h, http.MethodGet, bad, "", nil); rec.Code == http.StatusOK {
			t.Errorf("%s must not be served", bad)
		}
	}
}

// ---------------------------------------------------------------- extras.go

func seedOne(t *testing.T, h http.Handler) {
	t.Helper()
	rec := post(h, 0, `{"settings":{"rates":{"AZN":1},"storeName":"T","users":[{"id":"u","name":"Админ","role":"admin","hash":"SECRETHASH"}]},"products":[{"id":"p1","name":"Уголь","price":5}]}`)
	if rec.Code != 200 {
		t.Fatalf("seed: %d %s", rec.Code, rec.Body.String())
	}
}

func TestExtraBackupFolder(t *testing.T) {
	a, h := newTestApp(t)
	seedOne(t, h)
	extra := filepath.Join(t.TempDir(), "usb", "HookahPOS")

	// relative path and unwritable path are refused
	if rec := do(h, "POST", "/api/config/backup-dir", `{"dir":"relative/path"}`, map[string]string{"Content-Type": "application/json"}); rec.Code != 400 {
		t.Fatalf("relative path accepted: %d", rec.Code)
	}
	rec := do(h, "POST", "/api/config/backup-dir", `{"dir":"`+strings.ReplaceAll(extra, `\`, `\\`)+`"}`, map[string]string{"Content-Type": "application/json"})
	if rec.Code != 200 {
		t.Fatalf("set dir: %d %s", rec.Code, rec.Body.String())
	}
	entries, _ := os.ReadDir(extra)
	if len(entries) != 1 || !backupNameRe.MatchString(entries[0].Name()) {
		t.Fatalf("expected one backup copy in the extra folder, got %v", entries)
	}
	// config survives a restart
	b, _ := os.ReadFile(filepath.Join(a.dir, "config.json"))
	if !strings.Contains(string(b), "extraBackupDir") {
		t.Fatalf("config.json not written: %s", b)
	}
	a2 := &app{db: a.db, dir: a.dir}
	a2.loadConfig()
	if a2.cfg.ExtraBackupDir == "" {
		t.Fatal("config not reloaded")
	}
	// info shows status
	info := a.extraInfo()
	if info.LastOK == "" || info.LastError != "" || info.LastFile != entries[0].Name() {
		t.Fatalf("bad status %+v", info)
	}
	// pruning: more than extraKeep copies in the folder are cut down to extraKeep
	for i := 0; i < extraKeep+5; i++ {
		name := fmt.Sprintf("HookahPOS_2001%04d_000000.db", i+101)
		_ = os.WriteFile(filepath.Join(extra, name), []byte("x"), 0o600)
	}
	if rec := do(h, "POST", "/api/backups", `{}`, map[string]string{"Content-Type": "application/json"}); rec.Code != 200 {
		t.Fatalf("backup now: %d", rec.Code)
	}
	entries, _ = os.ReadDir(extra)
	if len(entries) != extraKeep {
		t.Fatalf("extra folder keeps %d copies, want %d", len(entries), extraKeep)
	}
	// a folder that disappears is reported, not ignored
	a.mu.Lock()
	a.cfg.ExtraBackupDir = filepath.Join(t.TempDir(), "f")
	a.mu.Unlock()
	_ = os.WriteFile(a.cfg.ExtraBackupDir, []byte("i am a file, not a folder"), 0o600)
	a.syncExtraBackup()
	if a.extraInfo().LastError == "" {
		t.Fatal("failure to copy must be visible in the status")
	}
	// disabling
	if rec := do(h, "POST", "/api/config/backup-dir", `{"dir":""}`, map[string]string{"Content-Type": "application/json"}); rec.Code != 200 || a.extraInfo().Dir != "" {
		t.Fatalf("disable failed: %d", rec.Code)
	}
}

func TestPhoneServer(t *testing.T) {
	mobileListen = "127.0.0.1:0"
	mobileTLSListen = "127.0.0.1:0"
	a, h := newTestApp(t)
	seedOne(t, h)
	hj := map[string]string{"Content-Type": "application/json"}
	rec := do(h, "POST", "/api/mobile", `{"enabled":true}`, hj)
	if rec.Code != 200 {
		t.Fatalf("enable: %d %s", rec.Code, rec.Body.String())
	}
	t.Cleanup(a.stopMobile)
	var info struct {
		Enabled bool   `json:"enabled"`
		Token   string `json:"token"`
		Error   string `json:"error"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &info)
	if !info.Enabled || len(info.Token) != 12 || info.Error != "" {
		t.Fatalf("bad info: %s", rec.Body.String())
	}
	a.mu.Lock()
	addr := a.mobile.Addr
	a.mu.Unlock()
	get := func(path, token string) (int, string) {
		req, _ := http.NewRequest("GET", "http://"+addr+path, nil)
		if token != "" {
			req.Header.Set("X-Token", token)
		}
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		b := new(strings.Builder)
		_, _ = fmt.Fprint(b, "")
		buf := make([]byte, 1<<16)
		for {
			n, e := resp.Body.Read(buf)
			b.Write(buf[:n])
			if e != nil {
				break
			}
		}
		return resp.StatusCode, b.String()
	}
	if code, body := get("/", ""); code != 200 || !strings.Contains(body, "<html") {
		t.Fatalf("phone page: %d", code)
	}
	if code, _ := get("/api/state", info.Token); code != 404 {
		t.Fatalf("the desktop API must not be reachable from the phone port: %d", code)
	}
	if code, _ := get("/m/data", ""); code != 403 {
		t.Fatalf("no token: %d", code)
	}
	if code, _ := get("/m/data", "wrong"); code != 403 {
		t.Fatalf("wrong token: %d", code)
	}
	code, body := get("/m/data", info.Token)
	if code != 200 || !strings.Contains(body, "Уголь") {
		t.Fatalf("data: %d %s", code, body)
	}
	if strings.Contains(body, "SECRETHASH") || strings.Contains(body, `"users"`) {
		t.Fatalf("logins must never be sent to the phone: %s", body)
	}
	// brute force is throttled
	for i := 0; i < 10; i++ {
		get("/m/data", "guess"+strconv.Itoa(i))
	}
	if code, _ := get("/m/data", info.Token); code != 429 {
		t.Fatalf("expected throttling after many wrong tokens, got %d", code)
	}
	// regenerate invalidates the old link; disabling closes the port
	rec = do(h, "POST", "/api/mobile", `{"enabled":true,"regenerate":true}`, hj)
	var info2 struct {
		Token string `json:"token"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &info2)
	if info2.Token == "" || info2.Token == info.Token {
		t.Fatal("token was not regenerated")
	}
	do(h, "POST", "/api/mobile", `{"enabled":false}`, hj)
	if _, err := http.Get("http://" + addr + "/"); err == nil {
		t.Fatal("port must be closed after disabling")
	}
}

func TestPhoneInventory(t *testing.T) {
	mobileListen = "127.0.0.1:0"
	mobileTLSListen = "127.0.0.1:0"
	a, h := newTestApp(t)
	seedOne(t, h)
	hj := map[string]string{"Content-Type": "application/json"}
	rec := do(h, "POST", "/api/mobile", `{"enabled":true}`, hj)
	if rec.Code != 200 {
		t.Fatalf("enable: %d %s", rec.Code, rec.Body.String())
	}
	t.Cleanup(a.stopMobile)
	var info struct {
		Token      string   `json:"token"`
		SecureUrls []string `json:"secureUrls"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &info)
	a.mu.Lock()
	addr := a.mobile.Addr
	tlsSrv := a.mobileTLS
	a.mu.Unlock()
	if tlsSrv == nil {
		t.Fatalf("https phone port did not start: %s", a.mobileTLSErr)
	}
	send := func(base string, cl *http.Client, method, path, token, body string) (int, string) {
		req, _ := http.NewRequest(method, base+path, strings.NewReader(body))
		if token != "" {
			req.Header.Set("X-Token", token)
		}
		if body != "" {
			req.Header.Set("Content-Type", "application/json")
		}
		resp, err := cl.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		b, _ := io.ReadAll(resp.Body)
		return resp.StatusCode, string(b)
	}
	plain := "http://" + addr
	if code, _ := send(plain, http.DefaultClient, "POST", "/m/inventory", "", `{"counts":{"p1":3}}`); code != 403 {
		t.Fatalf("no token must be refused: %d", code)
	}
	for _, bad := range []string{`{"counts":{"p1":-1}}`, `{"counts":{"a b":1}}`, `{"counts":{"p1":99999999}}`, `not json`} {
		if code, _ := send(plain, http.DefaultClient, "POST", "/m/inventory", info.Token, bad); code != 400 {
			t.Fatalf("%s must be 400, got %d", bad, code)
		}
	}
	if code, body := send(plain, http.DefaultClient, "POST", "/m/inventory", info.Token, `{"counts":{"p1":3,"p-2":0},"device":"Pixel"}`); code != 200 || !strings.Contains(body, `"n":2`) {
		t.Fatalf("save: %d %s", code, body)
	}
	if code, body := send(plain, http.DefaultClient, "GET", "/m/inventory", info.Token, ""); code != 200 || !strings.Contains(body, `"p1":3`) {
		t.Fatalf("phone read: %d %s", code, body)
	}
	// the desktop reads them and clears after applying
	if rec := do(h, "GET", "/api/phone-inventory", "", nil); rec.Code != 200 || !strings.Contains(rec.Body.String(), `"p-2":0`) || !strings.Contains(rec.Body.String(), "Pixel") {
		t.Fatalf("desktop read: %d %s", rec.Code, rec.Body.String())
	}
	if rec := do(h, "POST", "/api/phone-inventory", `{"clear":true}`, hj); rec.Code != 200 || strings.Contains(rec.Body.String(), `"p1"`) {
		t.Fatalf("clear: %d %s", rec.Code, rec.Body.String())
	}
	// the camera page and the same endpoints work over HTTPS with the self-signed certificate
	cl := &http.Client{Transport: &http.Transport{TLSClientConfig: &tls.Config{InsecureSkipVerify: true}}}
	secure := "https://" + tlsSrv.Addr
	if code, body := send(secure, cl, "GET", "/inv", "", ""); code != 200 || !strings.Contains(body, "<html") {
		t.Fatalf("inventory page over https: %d", code)
	}
	if code, _ := send(secure, cl, "POST", "/m/inventory", info.Token, `{"counts":{"p1":7}}`); code != 200 {
		t.Fatalf("https save: %d", code)
	}
	if got := a.loadPhoneInv().Counts["p1"]; got != 7 {
		t.Fatalf("https count not stored: %d", got)
	}
	// the certificate is reused between restarts, and the desktop API is not on the phone port
	c1, err := a.phoneCert()
	if err != nil {
		t.Fatal(err)
	}
	c2, _ := a.phoneCert()
	if string(c1.Certificate[0]) != string(c2.Certificate[0]) {
		t.Fatal("certificate must be kept between starts")
	}
	if code, _ := send(secure, cl, "GET", "/api/phone-inventory", info.Token, ""); code != 404 {
		t.Fatalf("desktop API must not be on the phone port: %d", code)
	}
	// disabled -> refuses even with the old token
	do(h, "POST", "/api/mobile", `{"enabled":false}`, hj)
	if _, err := cl.Get(secure + "/inv"); err == nil {
		t.Fatal("https port must be closed after disabling")
	}
}

func TestVersionCompare(t *testing.T) {
	cases := []struct {
		cand, cur string
		want      bool
	}{{"1.3.6", "1.3.5", true}, {"1.3.5", "1.3.5", false}, {"1.3.4", "1.3.5", false}, {"1.10.0", "1.9.9", true}, {"v2.0.0", "1.9.9", true}, {"1.0.0", "dev", true}, {"junk", "1.0.0", false}}
	for _, c := range cases {
		if got := versionNewer(c.cand, c.cur); got != c.want {
			t.Errorf("versionNewer(%q,%q)=%v want %v", c.cand, c.cur, got, c.want)
		}
	}
}

func TestUpdateUpload(t *testing.T) {
	old := version
	version = "1.3.5"
	t.Cleanup(func() { version = old })
	_, h := newTestApp(t)
	seedOne(t, h)
	exe := append([]byte("MZ"), make([]byte, 2<<20)...)
	up := func(name string, body []byte) (int, string) {
		req := httptest.NewRequest("POST", "http://"+listenAddr+"/api/update/upload?name="+name, strings.NewReader(string(body)))
		req.Header.Set("Content-Type", "application/octet-stream")
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		return rec.Code, rec.Body.String()
	}
	if code, body := up("evil.exe", exe); code != 400 || !strings.Contains(body, "имя файла") {
		t.Fatalf("foreign file accepted: %d %s", code, body)
	}
	if code, _ := up("HookahPOS_Setup_1.3.5_x64.exe", exe); code != 400 {
		t.Fatalf("same version accepted: %d", code)
	}
	if code, _ := up("HookahPOS_Setup_1.3.4_x64.exe", exe); code != 400 {
		t.Fatalf("downgrade accepted: %d", code)
	}
	if code, _ := up("HookahPOS_Setup_1.4.0_x64.exe", []byte("MZ short")); code != 400 {
		t.Fatalf("tiny file accepted: %d", code)
	}
	if code, body := up("HookahPOS_Setup_1.4.0_x64.exe", exe); code != 200 || !strings.Contains(body, `"1.4.0"`) {
		t.Fatalf("valid installer refused: %d %s", code, body)
	}
	// a zip as downloaded from GitHub Actions, with a matching and then a wrong checksum
	mk := func(sum string) []byte {
		var buf strings.Builder
		zw := zip.NewWriter(&buf)
		w, _ := zw.Create("HookahPOS_Setup_1.4.0_x64.exe")
		w.Write(exe)
		w, _ = zw.Create("SHA256SUMS.txt")
		fmt.Fprintf(w, "%s  HookahPOS_Setup_1.4.0_x64.exe\n", sum)
		zw.Close()
		return []byte(buf.String())
	}
	h256 := sha256.Sum256(exe)
	if code, body := up("artifact.zip", mk(hex.EncodeToString(h256[:]))); code != 200 {
		t.Fatalf("good zip refused: %d %s", code, body)
	}
	if code, body := up("artifact.zip", mk(strings.Repeat("0", 64))); code != 400 || !strings.Contains(body, "Контрольная сумма") {
		t.Fatalf("bad checksum accepted: %d %s", code, body)
	}
}

func TestUpdateCheckOnline(t *testing.T) {
	old := version
	version = "1.3.5"
	oldAPI := releaseAPI
	t.Cleanup(func() { version, releaseAPI = old, oldAPI })
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprint(w, `{"tag_name":"v1.4.0","body":"notes","assets":[]}`)
	}))
	defer srv.Close()
	releaseAPI = srv.URL
	_, h := newTestApp(t)
	rec := do(h, "POST", "/api/update/check", `{}`, map[string]string{"Content-Type": "application/json"})
	if rec.Code != 200 || !strings.Contains(rec.Body.String(), `"newer":true`) || !strings.Contains(rec.Body.String(), `"latest":"1.4.0"`) {
		t.Fatalf("check: %d %s", rec.Code, rec.Body.String())
	}
	srv.Close()
	rec = do(h, "POST", "/api/update/check", `{}`, map[string]string{"Content-Type": "application/json"})
	if !strings.Contains(rec.Body.String(), `"error"`) {
		t.Fatalf("offline must report an error: %s", rec.Body.String())
	}
}

func TestTelegram(t *testing.T) {
	type call struct{ path, chat, text string }
	var calls []call
	stub := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = r.ParseForm()
		calls = append(calls, call{r.URL.Path, r.Form.Get("chat_id"), r.Form.Get("text")})
		switch {
		case strings.Contains(r.URL.Path, "bot111111:BAD"):
			_, _ = w.Write([]byte(`{"ok":false,"description":"Unauthorized"}`))
		case strings.HasSuffix(r.URL.Path, "/getUpdates"):
			_, _ = w.Write([]byte(`{"ok":true,"result":[{"message":{"chat":{"id":555,"type":"private","first_name":"Али"}}},{"message":{"chat":{"id":555,"type":"private","first_name":"Али"}}},{"message":{"chat":{"id":-100123,"type":"group","title":"Касса"}}}]}`))
		default:
			_, _ = w.Write([]byte(`{"ok":true,"result":{}}`))
		}
	}))
	defer stub.Close()
	old := telegramBase
	telegramBase = stub.URL
	defer func() { telegramBase = old }()
	_, h := newTestApp(t)
	js := map[string]string{"Content-Type": "application/json"}
	const tok = "123456789:AAEabcdefghijklmnopqrstuvwxyz_12345"

	if rec := do(h, "POST", "/api/telegram/send", `{"text":"hi"}`, js); !strings.Contains(rec.Body.String(), "не настроен") {
		t.Fatalf("unconfigured: %s", rec.Body)
	}
	if rec := do(h, "POST", "/api/telegram", `{"token":"nonsense","chat":"1"}`, js); rec.Code != 400 {
		t.Fatalf("bad token accepted: %d", rec.Code)
	}
	if rec := do(h, "POST", "/api/telegram", `{"token":"`+tok+`","chat":"abc"}`, js); rec.Code != 400 {
		t.Fatalf("bad chat accepted: %d", rec.Code)
	}
	rec := do(h, "POST", "/api/telegram", `{"token":"`+tok+`","chat":"-100123"}`, js)
	if rec.Code != 200 || !strings.Contains(rec.Body.String(), `"configured":true`) || strings.Contains(rec.Body.String(), tok) {
		t.Fatalf("save: %d %s", rec.Code, rec.Body)
	}
	if rec = do(h, "GET", "/api/telegram", "", nil); strings.Contains(rec.Body.String(), tok) || !strings.Contains(rec.Body.String(), `"tokenSet":true`) {
		t.Fatalf("the token must never be returned: %s", rec.Body)
	}
	long := strings.Repeat("я", 5000)
	if rec = do(h, "POST", "/api/telegram/send", `{"text":"`+long+`"}`, js); !strings.Contains(rec.Body.String(), `"ok":true`) {
		t.Fatalf("send: %d %s", rec.Code, rec.Body)
	}
	last := calls[len(calls)-1]
	if !strings.Contains(last.path, "/bot"+tok+"/sendMessage") || last.chat != "-100123" || len([]rune(last.text)) != 4000 {
		t.Fatalf("telegram call: %+v (%d runes)", last, len([]rune(last.text)))
	}
	if rec = do(h, "POST", "/api/telegram/send", `{"test":true}`, js); !strings.Contains(rec.Body.String(), `"ok":true`) {
		t.Fatalf("test message: %s", rec.Body)
	}
	if rec = do(h, "POST", "/api/telegram/detect", `{}`, js); !strings.Contains(rec.Body.String(), `"id":555`) || !strings.Contains(rec.Body.String(), "Касса") || strings.Count(rec.Body.String(), `"id":555`) != 1 {
		t.Fatalf("detect: %s", rec.Body)
	}
	// Telegram refuses: the reason is shown
	if rec = do(h, "POST", "/api/telegram/detect", `{"token":"111111:BADaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}`, js); !strings.Contains(rec.Body.String(), "Unauthorized") {
		t.Fatalf("telegram error: %s", rec.Body)
	}
	// the token survives in config.json only
	if rec = do(h, "POST", "/api/telegram", `{"clear":true}`, js); !strings.Contains(rec.Body.String(), `"configured":false`) {
		t.Fatalf("clear: %s", rec.Body)
	}
}

func TestRollback(t *testing.T) {
	old := version
	version = "1.6.0"
	oldRel, oldAll := releaseAPI, releasesAPI
	t.Cleanup(func() { version, releaseAPI, releasesAPI = old, oldRel, oldAll })
	exe := append([]byte("MZ"), make([]byte, 2<<20)...)
	var srv *httptest.Server
	srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/all":
			asset := func(v string) string {
				return fmt.Sprintf(`{"name":"HookahPOS_Setup_%s_x64.exe","size":1,"browser_download_url":"%s/dl/%s"}`, v, srv.URL, v)
			}
			fmt.Fprintf(w, `[{"tag_name":"v1.7.0","body":"new","assets":[%s]},{"tag_name":"v1.6.0","body":"cur","assets":[%s]},{"tag_name":"v1.5.0","body":"licence","assets":[%s]},{"tag_name":"v1.4.1","body":"old","assets":[%s]},{"tag_name":"v1.5.1","body":"no installer","assets":[]}]`, asset("1.7.0"), asset("1.6.0"), asset("1.5.0"), asset("1.4.1"))
		case "/dl/1.5.0":
			_, _ = w.Write(exe)
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()
	releasesAPI = srv.URL + "/all"
	_, h := newTestApp(t)
	seedOne(t, h)
	js := map[string]string{"Content-Type": "application/json"}

	rec := do(h, "POST", "/api/update/releases", `{}`, js)
	b := rec.Body.String()
	if rec.Code != 200 || !strings.Contains(b, `"version":"1.5.0"`) || strings.Contains(b, `1.4.1`) || strings.Contains(b, `1.7.0`) || strings.Contains(b, `"version":"1.6.0"`) || strings.Contains(b, `1.5.1`) {
		t.Fatalf("releases must list only 1.5.0: %d %s", rec.Code, b)
	}
	for _, v := range []string{"1.4.1", "1.6.0", "1.7.0", "junk"} {
		if rec = do(h, "POST", "/api/update/install", `{"version":"`+v+`"}`, js); rec.Code != 409 {
			t.Fatalf("rollback to %s must be refused: %d %s", v, rec.Code, rec.Body)
		}
	}
	if rec = do(h, "POST", "/api/update/install", `{"version":"1.5.0"}`, js); rec.Code != 200 || !strings.Contains(rec.Body.String(), `"version":"1.5.0"`) {
		t.Fatalf("rollback to 1.5.0: %d %s", rec.Code, rec.Body)
	}
	// file route: rollback=1 is required for an older installer, and the floor still applies
	up := func(name, q string) int {
		req := httptest.NewRequest("POST", "http://"+listenAddr+"/api/update/upload?name="+name+q, strings.NewReader(string(exe)))
		req.Header.Set("Content-Type", "application/octet-stream")
		r := httptest.NewRecorder()
		h.ServeHTTP(r, req)
		return r.Code
	}
	if c := up("HookahPOS_Setup_1.5.0_x64.exe", ""); c != 400 {
		t.Fatalf("older installer without rollback flag: %d", c)
	}
	if c := up("HookahPOS_Setup_1.5.0_x64.exe", "&rollback=1"); c != 200 {
		t.Fatalf("older installer with rollback flag: %d", c)
	}
	if c := up("HookahPOS_Setup_1.4.1_x64.exe", "&rollback=1"); c != 400 {
		t.Fatalf("below the floor: %d", c)
	}
	if c := up("HookahPOS_Setup_1.7.0_x64.exe", "&rollback=1"); c != 400 {
		t.Fatalf("newer installer as rollback: %d", c)
	}
}

func TestWhatsApp(t *testing.T) {
	type call struct {
		auth string
		body map[string]any
	}
	var calls []call
	refuseText := false
	stub := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var b map[string]any
		_ = json.NewDecoder(r.Body).Decode(&b)
		calls = append(calls, call{r.Header.Get("Authorization"), b})
		if !strings.HasSuffix(r.URL.Path, "/123456789012345/messages") {
			w.WriteHeader(404)
			return
		}
		if refuseText && b["type"] == "text" {
			w.WriteHeader(400)
			_, _ = w.Write([]byte(`{"error":{"message":"Re-engagement message","code":131047}}`))
			return
		}
		_, _ = w.Write([]byte(`{"messages":[{"id":"wamid.X"}]}`))
	}))
	defer stub.Close()
	old := whatsappBase
	whatsappBase = stub.URL
	defer func() { whatsappBase = old }()
	_, h := newTestApp(t)
	js := map[string]string{"Content-Type": "application/json"}
	const tok = "EAAGabcdefghijklmnopqrstuvwxyz0123456789"

	if rec := do(h, "POST", "/api/whatsapp/send", `{"text":"hi"}`, js); !strings.Contains(rec.Body.String(), "не настроен") {
		t.Fatalf("unconfigured: %s", rec.Body)
	}
	for _, bad := range []string{
		`{"token":"short","phoneId":"123456789012345","to":"+994501234567"}`,
		`{"token":"` + tok + `","phoneId":"abc","to":"+994501234567"}`,
		`{"token":"` + tok + `","phoneId":"123456789012345","to":"hello"}`,
		`{"token":"` + tok + `","phoneId":"123456789012345","to":"+994501234567","template":"Bad Name"}`,
		`{"token":"` + tok + `","phoneId":"123456789012345","to":"+994501234567","lang":"русский"}`,
	} {
		if rec := do(h, "POST", "/api/whatsapp", bad, js); rec.Code != 400 {
			t.Fatalf("bad settings accepted: %s -> %d", bad, rec.Code)
		}
	}
	rec := do(h, "POST", "/api/whatsapp", `{"token":"`+tok+`","phoneId":"123456789012345","to":"+994 50 123-45-67"}`, js)
	if rec.Code != 200 || !strings.Contains(rec.Body.String(), `"configured":true`) || !strings.Contains(rec.Body.String(), `"to":"+994501234567"`) || strings.Contains(rec.Body.String(), tok) {
		t.Fatalf("save: %d %s", rec.Code, rec.Body)
	}
	if rec = do(h, "GET", "/api/whatsapp", "", nil); strings.Contains(rec.Body.String(), tok) || !strings.Contains(rec.Body.String(), `"tokenSet":true`) {
		t.Fatalf("token must never come back: %s", rec.Body)
	}
	// plain text goes out as text
	if rec = do(h, "POST", "/api/whatsapp/send", `{"text":"Смена №1\nВыручка 100"}`, js); !strings.Contains(rec.Body.String(), `"ok":true`) {
		t.Fatalf("send: %s", rec.Body)
	}
	last := calls[len(calls)-1]
	if last.auth != "Bearer "+tok || last.body["type"] != "text" || last.body["to"] != "+994501234567" || last.body["messaging_product"] != "whatsapp" {
		t.Fatalf("text request: %+v", last)
	}
	// text refused (outside the 24 h window), no template: the reason is reported
	refuseText = true
	if rec = do(h, "POST", "/api/whatsapp/send", `{"text":"x"}`, js); !strings.Contains(rec.Body.String(), `"ok":false`) || !strings.Contains(rec.Body.String(), "Re-engagement") {
		t.Fatalf("refusal must be reported: %s", rec.Body)
	}
	// with a template the report goes out through it, as one line
	do(h, "POST", "/api/whatsapp", `{"phoneId":"123456789012345","to":"+994501234567","template":"shift_report","lang":"ru"}`, js)
	before := len(calls)
	if rec = do(h, "POST", "/api/whatsapp/send", `{"text":"Смена №1\n\nВыручка:    100\tAZN"}`, js); !strings.Contains(rec.Body.String(), `"ok":true`) {
		t.Fatalf("template fallback: %s", rec.Body)
	}
	if len(calls) != before+2 {
		t.Fatalf("expected a text try and a template send, got %d calls", len(calls)-before)
	}
	tpl := calls[len(calls)-1].body
	raw, _ := json.Marshal(tpl)
	if tpl["type"] != "template" || !strings.Contains(string(raw), `"shift_report"`) || !strings.Contains(string(raw), `"ru"`) || strings.Contains(string(raw), `\n`) || strings.Contains(string(raw), `\t`) || strings.Contains(string(raw), "    ") {
		t.Fatalf("template request: %s", raw)
	}
	if !strings.Contains(string(raw), "Смена №1 | Выручка: 100 AZN") {
		t.Fatalf("template text not compacted: %s", raw)
	}
	if rec = do(h, "POST", "/api/whatsapp", `{"clear":true}`, js); strings.Contains(rec.Body.String(), `"configured":true`) {
		t.Fatalf("clear: %s", rec.Body)
	}
}
