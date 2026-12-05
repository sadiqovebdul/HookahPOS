// License: a 14-day trial from the first launch, then a signed offline key (see internal/lic).
//
// The state (first launch, last time seen, entered key) is kept in three places outside the
// database — a file in the data folder, a file in %LOCALAPPDATA% and the registry — each signed
// with an HMAC, so deleting one copy does not restart the trial. The clock can not go backwards:
// the program remembers the latest time it has seen. When the license is over, writes to the
// database are refused (402), so the program stops working; reading data/export stays possible.
//
// This is a deterrent against casual copying, not DRM: anyone with the source code and a
// compiler can remove it.
package main

import (
	"crypto/ed25519"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"hookahpos/internal/lic"
)

const trialDays = 14

// licensePublicKey is the public half of licgen.key (base64). Keys are signed with the private half.
const licensePublicKey = "WBI0+DtIK1Qk4APN6+GHmalmYBeEsrANT5cPBd2q9f8="

var (
	licPub        = mustPub(licensePublicKey)
	machineIDFunc = machineID
	guidFunc      = machineGUID
	licHMACKey    = []byte("HookahPOS/license-record/v1/Abo-Team-MMC")
)

func mustPub(b64 string) ed25519.PublicKey {
	b, err := base64.StdEncoding.DecodeString(b64)
	if err != nil || len(b) != ed25519.PublicKeySize {
		return nil
	}
	return ed25519.PublicKey(b)
}

// machineID is a short stable code of this computer (derived from the Windows MachineGuid).
func machineID() string {
	g := strings.ToLower(strings.TrimSpace(guidFunc()))
	if g == "" {
		h, _ := os.Hostname()
		g = "host:" + strings.ToLower(h)
	}
	sum := sha256.Sum256([]byte("hookahpos-machine|" + g))
	return lic.NormalizeMachine(hex.EncodeToString(sum[:8]))
}

type licStatus struct {
	State     string `json:"state"` // trial | licensed | expired
	Active    bool   `json:"active"`
	MachineID string `json:"machineId"`
	Expires   string `json:"expires,omitempty"` // last valid day (license or trial)
	DaysLeft  int    `json:"daysLeft"`
	Unlimited bool   `json:"unlimited,omitempty"`
	Customer  string `json:"customer,omitempty"`
	Reason    string `json:"reason,omitempty"` // when expired: trial_over | key_expired | wrong_machine
	TrialDays int    `json:"trialDays"`
	ClockBack bool   `json:"clockBack,omitempty"`
}

type licRecord struct {
	First, Last time.Time
	Key         string
}

type licFile struct {
	First string `json:"first"`
	Last  string `json:"last"`
	Key   string `json:"key,omitempty"`
	Sig   string `json:"sig"`
}

func (f licFile) mac() string {
	h := hmac.New(sha256.New, licHMACKey)
	h.Write([]byte(f.First + "|" + f.Last + "|" + f.Key))
	return hex.EncodeToString(h.Sum(nil))
}

func (r licRecord) encode() []byte {
	f := licFile{First: r.First.UTC().Format(time.RFC3339), Last: r.Last.UTC().Format(time.RFC3339), Key: r.Key}
	f.Sig = f.mac()
	b, _ := json.Marshal(f)
	return b
}

func decodeLicRecord(b []byte) (licRecord, bool) {
	var f licFile
	if json.Unmarshal(b, &f) != nil || !hmac.Equal([]byte(f.Sig), []byte(f.mac())) {
		return licRecord{}, false
	}
	first, e1 := time.Parse(time.RFC3339, f.First)
	last, e2 := time.Parse(time.RFC3339, f.Last)
	if e1 != nil || e2 != nil {
		return licRecord{}, false
	}
	return licRecord{First: first, Last: last, Key: f.Key}, true
}

// licLoc is one place where the record is kept.
type licLoc struct {
	read  func() []byte
	write func([]byte)
}

func fileLoc(path string) licLoc {
	return licLoc{
		read: func() []byte { b, _ := os.ReadFile(path); return b },
		write: func(b []byte) {
			_ = os.MkdirAll(filepath.Dir(path), 0o755)
			_ = os.WriteFile(path, b, 0o600)
		},
	}
}

func regLoc() licLoc {
	return licLoc{
		read:  func() []byte { return []byte(regReadString(`Software\HookahPOS`, "Lic")) },
		write: func(b []byte) { regWriteString(`Software\HookahPOS`, "Lic", string(b)) },
	}
}

type licenseMgr struct {
	mu        sync.Mutex
	locs      []licLoc
	rec       licRecord
	persisted time.Time // Last as written to disk
}

// newLicenseMgr reads all copies of the record, merges them (earliest start, latest time seen,
// best valid key) and writes the result back. mirrors adds the copies outside the data folder.
func newLicenseMgr(dir string, mirrors bool, now time.Time) *licenseMgr {
	m := &licenseMgr{locs: []licLoc{fileLoc(filepath.Join(dir, "license.json"))}}
	if mirrors {
		if cache, err := os.UserCacheDir(); err == nil {
			m.locs = append(m.locs, fileLoc(filepath.Join(cache, "HookahPOS", "license.dat")))
		}
		m.locs = append(m.locs, regLoc())
	}
	var recs []licRecord
	for _, l := range m.locs {
		if r, ok := decodeLicRecord(l.read()); ok {
			recs = append(recs, r)
		}
	}
	if len(recs) == 0 {
		m.rec = licRecord{First: now, Last: now}
	} else {
		m.rec = recs[0]
		for _, r := range recs[1:] {
			if r.First.Before(m.rec.First) {
				m.rec.First = r.First
			}
			if r.Last.After(m.rec.Last) {
				m.rec.Last = r.Last
			}
		}
		m.rec.Key = bestKey(recs)
	}
	m.persist()
	return m
}

// bestKey picks the stored key that is valid for this computer and lasts the longest.
func bestKey(recs []licRecord) string {
	best, bestExp := "", ""
	for _, r := range recs {
		if r.Key == "" {
			continue
		}
		p, err := lic.Verify(licPub, r.Key)
		if err != nil {
			continue
		}
		exp := p.Expires
		if exp == "" {
			exp = "9999-12-31"
		}
		if best == "" || exp > bestExp {
			best, bestExp = r.Key, exp
		}
	}
	return best
}

func (m *licenseMgr) persist() {
	b := m.rec.encode()
	for _, l := range m.locs {
		l.write(b)
	}
	m.persisted = m.rec.Last
}

func daysBetween(from, to string) int {
	a, e1 := time.Parse(lic.DateFmt, from)
	b, e2 := time.Parse(lic.DateFmt, to)
	if e1 != nil || e2 != nil {
		return 0
	}
	return int(b.Sub(a).Hours() / 24)
}

// evalLicense is the pure decision: what is allowed at time eff (which never goes backwards).
func evalLicense(rec licRecord, eff time.Time, machine string) licStatus {
	st := licStatus{MachineID: machine, TrialDays: trialDays}
	today := eff.Format(lic.DateFmt)
	reason := ""
	if rec.Key != "" {
		p, err := lic.Verify(licPub, rec.Key)
		switch {
		case err != nil:
			// A damaged or foreign key counts as no key.
		case p.Machine != lic.Any && p.Machine != machine:
			reason = "wrong_machine"
		case p.Expires == "":
			st.State, st.Active, st.Unlimited, st.Customer = "licensed", true, true, p.Customer
			return st
		case today <= p.Expires:
			st.State, st.Active, st.Customer, st.Expires = "licensed", true, p.Customer, p.Expires
			st.DaysLeft = daysBetween(today, p.Expires)
			return st
		default:
			reason = "key_expired"
			st.Expires = p.Expires
			st.Customer = p.Customer
		}
	}
	end := rec.First.Add(trialDays * 24 * time.Hour)
	if eff.Before(end) {
		st.State, st.Active, st.Reason = "trial", true, ""
		st.DaysLeft = int((end.Sub(eff) + 24*time.Hour - 1) / (24 * time.Hour))
		st.Expires = end.Format(lic.DateFmt)
		return st
	}
	if reason == "" {
		reason = "trial_over"
		st.Expires = end.Format(lic.DateFmt)
	}
	st.State, st.Active, st.Reason = "expired", false, reason
	return st
}

func (m *licenseMgr) status(now time.Time) licStatus {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.statusLocked(now)
}

func (m *licenseMgr) statusLocked(now time.Time) licStatus {
	eff := now
	back := false
	if now.Before(m.rec.Last) {
		eff = m.rec.Last
		back = m.rec.Last.Sub(now) > 24*time.Hour
	} else if now.After(m.rec.Last) {
		m.rec.Last = now
		if now.Sub(m.persisted) >= 10*time.Minute {
			m.persist()
		}
	}
	st := evalLicense(m.rec, eff, machineIDFunc())
	st.ClockBack = back
	return st
}

var (
	errLicFormat    = errors.New("format")
	errLicSignature = errors.New("signature")
	errLicMachine   = errors.New("machine")
	errLicExpired   = errors.New("expired")
)

func (m *licenseMgr) activate(key string, now time.Time) (licStatus, error) {
	p, err := lic.Verify(licPub, key)
	switch {
	case errors.Is(err, lic.ErrSignature):
		return licStatus{}, errLicSignature
	case err != nil:
		return licStatus{}, errLicFormat
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if p.Machine != lic.Any && p.Machine != machineIDFunc() {
		return licStatus{}, errLicMachine
	}
	eff := now
	if m.rec.Last.After(eff) {
		eff = m.rec.Last
	}
	if p.Expires != "" && eff.Format(lic.DateFmt) > p.Expires {
		return licStatus{}, errLicExpired
	}
	m.rec.Key = lic.Clean(key)
	if eff.After(m.rec.Last) {
		m.rec.Last = eff
	}
	m.persist()
	return m.statusLocked(now), nil
}

// ---------------------------------------------------------------- HTTP

func (a *app) clock() time.Time {
	if a.now != nil {
		return a.now()
	}
	return time.Now()
}

// licenseActive is false once the trial/license is over. (An app without a manager — only in tests — is open.)
func (a *app) licenseActive() bool {
	if a.lic == nil {
		return true
	}
	return a.lic.status(a.clock()).Active
}

func (a *app) licenseHandler(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		w.Header().Set("Allow", "GET")
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if a.lic == nil {
		http.Error(w, "license not initialised", http.StatusInternalServerError)
		return
	}
	writeJSON(w, http.StatusOK, a.lic.status(a.clock()))
}

func (a *app) licenseActivateHandler(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Key string `json:"key"`
	}
	if !readJSONBody(w, r, &req) {
		return
	}
	if a.lic == nil {
		http.Error(w, "license not initialised", http.StatusInternalServerError)
		return
	}
	st, err := a.lic.activate(req.Key, a.clock())
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
		return
	}
	log.Printf("license activated: customer=%q expires=%q unlimited=%v", st.Customer, st.Expires, st.Unlimited)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "license": st})
}

// licenseGate refuses every change of the database while the license is over.
func (a *app) licenseGate(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodPost {
			switch r.URL.Path {
			case "/api/state", "/api/sync", "/api/backups/restore":
				if !a.licenseActive() {
					writeJSON(w, http.StatusPaymentRequired, map[string]any{"error": "license"})
					return
				}
			}
		}
		next.ServeHTTP(w, r)
	})
}
