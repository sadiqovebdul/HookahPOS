package main

import (
	"crypto/ed25519"
	"crypto/rand"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"hookahpos/internal/lic"
)

const testMachine = "1A2B-3C4D-5E6F-7A8B"

// licTestKeys swaps in a throw-away key pair and a fixed machine ID.
func licTestKeys(t *testing.T) ed25519.PrivateKey {
	t.Helper()
	pub, priv, _ := ed25519.GenerateKey(rand.Reader)
	oldPub, oldM := licPub, machineIDFunc
	licPub, machineIDFunc = pub, func() string { return testMachine }
	t.Cleanup(func() { licPub, machineIDFunc = oldPub, oldM })
	return priv
}

func mkKey(t *testing.T, priv ed25519.PrivateKey, machine, expires string) string {
	t.Helper()
	k, err := lic.Sign(priv, lic.Payload{Machine: machine, Expires: expires, Customer: "Test shop"})
	if err != nil {
		t.Fatal(err)
	}
	return k
}

var t0 = time.Date(2026, 12, 5, 10, 0, 0, 0, time.UTC)

func TestLicenseTrialAndExpiry(t *testing.T) {
	licTestKeys(t)
	m := newLicenseMgr(t.TempDir(), false, t0)
	st := m.status(t0)
	if st.State != "trial" || !st.Active || st.DaysLeft != 14 {
		t.Fatalf("day 0: %+v", st)
	}
	if st = m.status(t0.Add(13*24*time.Hour + time.Hour)); st.State != "trial" || st.DaysLeft != 1 {
		t.Fatalf("day 13: %+v", st)
	}
	if st = m.status(t0.Add(14 * 24 * time.Hour)); st.State != "expired" || st.Active || st.Reason != "trial_over" {
		t.Fatalf("day 14: %+v", st)
	}
}

func TestLicenseActivateRules(t *testing.T) {
	priv := licTestKeys(t)
	other, _ := func() (ed25519.PrivateKey, error) { _, p, e := ed25519.GenerateKey(rand.Reader); return p, e }()
	m := newLicenseMgr(t.TempDir(), false, t0)
	late := t0.Add(30 * 24 * time.Hour) // trial is over
	if st := m.status(late); st.Active {
		t.Fatal("should be locked")
	}
	cases := []struct {
		name, key string
		want      error
	}{
		{"garbage", "hello", errLicFormat},
		{"foreign signature", mkKey(t, other, testMachine, "2027-12-05"), errLicSignature},
		{"other computer", mkKey(t, priv, "FFFF-FFFF-FFFF-FFFF", "2027-12-05"), errLicMachine},
		{"already over", mkKey(t, priv, testMachine, "2026-12-30"), errLicExpired},
	}
	for _, c := range cases {
		if _, err := m.activate(c.key, late); err != c.want {
			t.Errorf("%s: got %v want %v", c.name, err, c.want)
		}
	}
	if st := m.status(late); st.Active {
		t.Fatal("rejected keys must not unlock")
	}
	// a pasted key with line breaks works; last day is inclusive
	key := mkKey(t, priv, testMachine, "2027-01-31")
	wrapped := key[:40] + "\r\n  " + key[40:]
	st, err := m.activate(wrapped, late)
	if err != nil || st.State != "licensed" || !st.Active || st.Customer != "Test shop" {
		t.Fatalf("activate: %+v %v", st, err)
	}
	wantDays := daysBetween("2027-01-04", "2027-01-31")
	if st.DaysLeft != wantDays {
		t.Fatalf("days left %d want %d", st.DaysLeft, wantDays)
	}
	lastDay := time.Date(2027, 1, 31, 23, 59, 0, 0, time.UTC)
	if st = m.status(lastDay); !st.Active || st.DaysLeft != 0 {
		t.Fatalf("last day: %+v", st)
	}
	if st = m.status(lastDay.Add(2 * time.Minute)); st.Active || st.Reason != "key_expired" {
		t.Fatalf("day after: %+v", st)
	}
	// renewal with a new key
	if st, err = m.activate(mkKey(t, priv, lic.Any, ""), lastDay.Add(time.Hour)); err != nil || !st.Active || !st.Unlimited {
		t.Fatalf("renew: %+v %v", st, err)
	}
}

func TestLicensePersistenceAndTamper(t *testing.T) {
	priv := licTestKeys(t)
	dir := t.TempDir()
	mirror := filepath.Join(t.TempDir(), "m.dat")
	mk := func(now time.Time) *licenseMgr {
		m := &licenseMgr{locs: []licLoc{fileLoc(filepath.Join(dir, "license.json")), fileLoc(mirror)}}
		// same loading logic as newLicenseMgr, but with explicit locations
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
			}
			m.rec.Key = bestKey(recs)
		}
		m.persist()
		return m
	}
	m := mk(t0)
	if _, err := m.activate(mkKey(t, priv, testMachine, "2027-06-01"), t0); err != nil {
		t.Fatal(err)
	}
	// restart: key and start survive
	if st := mk(t0.Add(time.Hour)).status(t0.Add(time.Hour)); st.State != "licensed" {
		t.Fatalf("after restart: %+v", st)
	}
	// deleting one copy does not restart anything
	_ = os.Remove(filepath.Join(dir, "license.json"))
	m2 := mk(t0.Add(40 * 24 * time.Hour))
	if !m2.rec.First.Equal(t0) {
		t.Fatalf("start lost: %v", m2.rec.First)
	}
	// editing a copy by hand invalidates it (and the other copy still counts)
	b, _ := os.ReadFile(mirror)
	_ = os.WriteFile(mirror, []byte(strings.Replace(string(b), "2026-12-05", "2030-01-01", 1)), 0o600)
	_ = os.WriteFile(filepath.Join(dir, "license.json"), []byte(strings.Replace(string(b), `"first":"2026`, `"first":"2031`, 1)), 0o600)
	if _, ok := decodeLicRecord(mustRead(t, filepath.Join(dir, "license.json"))); ok {
		t.Fatal("edited record must not verify")
	}
}

func mustRead(t *testing.T, p string) []byte {
	t.Helper()
	b, err := os.ReadFile(p)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func TestLicenseClockRollback(t *testing.T) {
	licTestKeys(t)
	m := newLicenseMgr(t.TempDir(), false, t0)
	if st := m.status(t0.Add(20 * 24 * time.Hour)); st.Active {
		t.Fatal("trial should be over")
	}
	// turning the clock back must not bring the trial back
	st := m.status(t0.Add(time.Hour))
	if st.Active || !st.ClockBack {
		t.Fatalf("rollback: %+v", st)
	}
}

func TestLicenseHTTP(t *testing.T) {
	priv := licTestKeys(t)
	a, h := newTestApp(t)
	now := t0
	a.now = func() time.Time { return now }
	a.lic = newLicenseMgr(t.TempDir(), false, now) // fresh dir: newTestApp already stored the real clock in a.dir
	js := map[string]string{"Content-Type": "application/json"}

	if rec := do(h, "GET", "/api/license", "", nil); rec.Code != 200 || !strings.Contains(rec.Body.String(), `"trial"`) || !strings.Contains(rec.Body.String(), testMachine) {
		t.Fatalf("license info: %d %s", rec.Code, rec.Body)
	}
	rec := do(h, "GET", "/api/state", "", nil)
	if rec.Code != 200 {
		t.Fatalf("state: %d", rec.Code)
	}
	save := func() int {
		return do(h, "POST", "/api/sync", `{"upsert":{"products":[{"id":"p1","name":"x"}]}}`, map[string]string{"Content-Type": "application/json", "X-Rev": "0"}).Code
	}
	if c := save(); c != 200 {
		t.Fatalf("sync during trial: %d", c)
	}
	now = t0.Add(15 * 24 * time.Hour)
	if c := save(); c != http.StatusPaymentRequired {
		t.Fatalf("sync after trial must be refused, got %d", c)
	}
	if rec = do(h, "POST", "/api/state", `{}`, map[string]string{"Content-Type": "application/json", "X-Rev": "1"}); rec.Code != http.StatusPaymentRequired {
		t.Fatalf("state write must be refused, got %d", rec.Code)
	}
	if rec = do(h, "POST", "/api/backups/restore", `{"name":"x"}`, js); rec.Code != http.StatusPaymentRequired {
		t.Fatalf("restore must be refused, got %d", rec.Code)
	}
	if rec = do(h, "GET", "/api/state", "", nil); rec.Code != 200 {
		t.Fatalf("reading must stay possible, got %d", rec.Code)
	}
	// phone page is locked too
	mrec := httptest.NewRecorder()
	a.mobileData(mrec, httptest.NewRequest("GET", "/m/data", nil))
	if mrec.Code != http.StatusPaymentRequired {
		t.Fatalf("phone data must be refused, got %d", mrec.Code)
	}
	// activation over HTTP
	if rec = do(h, "POST", "/api/license/activate", `{"key":"nonsense"}`, js); rec.Code != 400 || !strings.Contains(rec.Body.String(), "format") {
		t.Fatalf("bad key: %d %s", rec.Code, rec.Body)
	}
	good := mkKey(t, priv, testMachine, now.AddDate(0, 1, 0).Format(lic.DateFmt))
	if rec = do(h, "POST", "/api/license/activate", `{"key":"`+good+`"}`, js); rec.Code != 200 || !strings.Contains(rec.Body.String(), `"licensed"`) {
		t.Fatalf("activate: %d %s", rec.Code, rec.Body)
	}
	// rev moved on after the first successful sync
	if c := do(h, "POST", "/api/sync", `{"upsert":{"products":[{"id":"p2","name":"y"}]}}`, map[string]string{"Content-Type": "application/json", "X-Rev": "1"}).Code; c != 200 {
		t.Fatalf("sync after activation: %d", c)
	}
}

func TestAddMonths(t *testing.T) {
	d := func(s string) time.Time { x, _ := time.Parse(lic.DateFmt, s); return x }
	for _, c := range []struct {
		from string
		n    int
		want string
	}{
		{"2026-12-05", 1, "2027-01-05"},
		{"2026-12-05", 12, "2027-12-05"},
		{"2027-01-31", 1, "2027-02-28"},
		{"2028-01-31", 1, "2028-02-29"},
		{"2026-11-30", 3, "2027-02-28"},
	} {
		if got := lic.AddMonths(d(c.from), c.n).Format(lic.DateFmt); got != c.want {
			t.Errorf("%s+%d = %s want %s", c.from, c.n, got, c.want)
		}
	}
}

func TestMachineIDStable(t *testing.T) {
	old := guidFunc
	t.Cleanup(func() { guidFunc = old })
	guidFunc = func() string { return "ABC-123" }
	a, b := machineID(), machineID()
	if a != b || lic.NormalizeMachine(a) != a {
		t.Fatalf("bad machine id %q", a)
	}
	guidFunc = func() string { return "ABC-124" }
	if machineID() == a {
		t.Fatal("different computers must differ")
	}
}
