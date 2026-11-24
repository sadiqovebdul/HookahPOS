package main

import (
	"encoding/json"
	"io"
	"log"
	"net/http"
	"strconv"
	"strings"
)

// syncRequest is an incremental change set: only the records that changed travel
// to the server, so saving a sale costs the same with 10 or 500 000 receipts.
type syncRequest struct {
	Settings json.RawMessage              `json:"settings"`
	Upsert   map[string][]json.RawMessage `json:"upsert"`
	Delete   map[string][]string          `json:"delete"`
}

func isCollection(name string) bool {
	for _, c := range collections {
		if c == name {
			return true
		}
	}
	return false
}

// syncState applies a change set inside one transaction, guarded by the revision counter.
func (a *app) syncState(w http.ResponseWriter, r *http.Request) {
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
	var req syncRequest
	if err := json.Unmarshal(body, &req); err != nil {
		http.Error(w, "invalid sync payload", http.StatusBadRequest)
		return
	}
	// Validate everything before touching the database.
	ids := make(map[string][]string, len(req.Upsert))
	for table, rows := range req.Upsert {
		if !isCollection(table) {
			http.Error(w, "unknown collection: "+table, http.StatusBadRequest)
			return
		}
		for _, item := range rows {
			var row storedRow
			if err := json.Unmarshal(item, &row); err != nil || strings.TrimSpace(row.ID) == "" {
				http.Error(w, "record without id in "+table, http.StatusBadRequest)
				return
			}
			ids[table] = append(ids[table], row.ID)
		}
	}
	for table, list := range req.Delete {
		if !isCollection(table) {
			http.Error(w, "unknown collection: "+table, http.StatusBadRequest)
			return
		}
		for _, id := range list {
			if strings.TrimSpace(id) == "" {
				http.Error(w, "empty id in delete list of "+table, http.StatusBadRequest)
				return
			}
		}
	}
	if len(req.Settings) > 0 && (!json.Valid(req.Settings) || req.Settings[0] != '{') {
		http.Error(w, "invalid settings", http.StatusBadRequest)
		return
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
		log.Printf("SQLite sync: %v", e)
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
	if len(req.Settings) > 0 {
		if _, err = tx.Exec(`INSERT INTO app_settings(id,payload) VALUES(1,?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload`, string(req.Settings)); err != nil {
			fail(err)
			return
		}
	}
	for table, list := range req.Delete {
		for _, id := range list {
			if _, err = tx.Exec(`DELETE FROM `+table+` WHERE id=?`, id); err != nil {
				fail(err)
				return
			}
		}
	}
	for table, rows := range req.Upsert {
		stmt, e := tx.Prepare(`INSERT INTO ` + table + `(id,sort_order,payload) VALUES(?,(SELECT COALESCE(MAX(sort_order),-1)+1 FROM ` + table + `),?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload`)
		if e != nil {
			fail(e)
			return
		}
		for i, raw := range rows {
			if _, e = stmt.Exec(ids[table][i], string(raw)); e != nil {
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
