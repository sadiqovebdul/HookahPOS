package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"time"
)

var backupNameRe = regexp.MustCompile(`^HookahPOS_\d{8}_\d{6}\.db$`)

type backupInfo struct {
	Name    string `json:"name"`
	Size    int64  `json:"size"`
	ModTime string `json:"modTime"`
}

func (a *app) listBackups() ([]backupInfo, error) {
	entries, err := os.ReadDir(a.backupDir())
	if errors.Is(err, os.ErrNotExist) {
		return []backupInfo{}, nil
	}
	if err != nil {
		return nil, err
	}
	list := make([]backupInfo, 0, len(entries))
	for _, e := range entries {
		if e.IsDir() || !backupNameRe.MatchString(e.Name()) {
			continue
		}
		info, err := e.Info()
		if err != nil {
			continue
		}
		list = append(list, backupInfo{Name: e.Name(), Size: info.Size(), ModTime: info.ModTime().Format(time.RFC3339)})
	}
	sort.Slice(list, func(i, j int) bool { return list[i].Name > list[j].Name })
	return list, nil
}

// restoreBackup replaces the current data with the content of a backup file.
// A safety copy of the current data is written first, and the revision counter
// is bumped so any other open window is forced to reload.
func (a *app) restoreBackup(name string) error {
	if !backupNameRe.MatchString(name) {
		return errors.New("invalid backup name")
	}
	orig := filepath.Join(a.backupDir(), name)
	if _, err := os.Stat(orig); err != nil {
		return err
	}
	// Work on a private copy: the safety backup below may prune old files, including this one.
	src := orig + ".restore"
	if err := copyFile(orig, src); err != nil {
		return fmt.Errorf("copy backup: %w", err)
	}
	defer os.Remove(src)
	if err := a.backupIfDue(true); err != nil { // safety copy of what is about to be replaced
		return fmt.Errorf("safety backup: %w", err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	conn, err := a.db.Conn(ctx) // ATTACH is per-connection: pin one
	if err != nil {
		return err
	}
	defer conn.Close()
	if _, err := conn.ExecContext(ctx, `ATTACH DATABASE ? AS bk`, src); err != nil {
		return err
	}
	defer conn.ExecContext(context.Background(), `DETACH DATABASE bk`)

	var check string
	if err := conn.QueryRowContext(ctx, `PRAGMA bk.quick_check`).Scan(&check); err != nil || check != "ok" {
		return errors.New("backup file failed the integrity check")
	}
	has := func(table string) bool {
		var n int
		_ = conn.QueryRowContext(ctx, `SELECT COUNT(*) FROM bk.sqlite_master WHERE type='table' AND name=?`, table).Scan(&n)
		return n > 0
	}
	if !has("app_settings") && !has("products") {
		return errors.New("file is not a HookahPOS database")
	}

	tx, err := conn.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if _, err := tx.ExecContext(ctx, `DELETE FROM main.app_settings`); err != nil {
		return err
	}
	if has("app_settings") {
		if _, err := tx.ExecContext(ctx, `INSERT INTO main.app_settings(id,payload) SELECT id,payload FROM bk.app_settings`); err != nil {
			return err
		}
	}
	for _, table := range collections {
		if _, err := tx.ExecContext(ctx, `DELETE FROM main.`+table); err != nil {
			return err
		}
		if has(table) {
			if _, err := tx.ExecContext(ctx, `INSERT INTO main.`+table+`(id,sort_order,payload) SELECT id,sort_order,payload FROM bk.`+table); err != nil {
				return err
			}
		}
	}
	var rev int64
	err = tx.QueryRowContext(ctx, `SELECT value FROM main.app_meta WHERE key='rev'`).Scan(&rev)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return err
	}
	if _, err := tx.ExecContext(ctx, `INSERT INTO main.app_meta(key,value) VALUES('rev',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`, rev+1); err != nil {
		return err
	}
	return tx.Commit()
}

func (a *app) backupsHandler(w http.ResponseWriter, r *http.Request) {
	switch r.Method {
	case http.MethodGet:
		list, err := a.listBackups()
		if err != nil {
			http.Error(w, "cannot read backups", http.StatusInternalServerError)
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"backups": list, "dir": a.backupDir()})
	case http.MethodPost:
		if err := a.backupIfDue(true); err != nil {
			http.Error(w, "backup failed: "+err.Error(), http.StatusInternalServerError)
			return
		}
		a.syncExtraBackup()
		list, _ := a.listBackups()
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "backups": list, "extra": a.extraInfo()})
	default:
		w.Header().Set("Allow", "GET, POST")
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
	}
}

func (a *app) restoreHandler(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, 4096)
	body, err := io.ReadAll(r.Body)
	if err != nil {
		http.Error(w, "bad request", http.StatusBadRequest)
		return
	}
	var req struct {
		Name string `json:"name"`
	}
	if err := json.Unmarshal(body, &req); err != nil || req.Name == "" {
		http.Error(w, "bad request", http.StatusBadRequest)
		return
	}
	if err := a.restoreBackup(req.Name); err != nil {
		http.Error(w, "restore failed: "+err.Error(), http.StatusInternalServerError)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (a *app) infoHandler(w http.ResponseWriter, r *http.Request) {
	a.clientSeen.Store(time.Now().UnixNano())
	writeJSON(w, http.StatusOK, map[string]any{
		"boot":      a.boot,
		"version":   version,
		"dataDir":   a.dir,
		"backupDir": a.backupDir(),
		"listen":    listenAddr,
		"extra":     a.extraInfo(),
		"mobile":    a.mobileInfo(),
	})
}

func copyFile(from, to string) error {
	in, err := os.Open(from)
	if err != nil {
		return err
	}
	defer in.Close()
	out, err := os.OpenFile(to, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	if _, err := io.Copy(out, in); err != nil {
		out.Close()
		return err
	}
	return out.Close()
}
