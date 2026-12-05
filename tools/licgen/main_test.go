package main

import (
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"os"
	"path/filepath"
	"testing"
	"time"

	"hookahpos/internal/lic"
)

func TestIssueAndVerify(t *testing.T) {
	dir := t.TempDir()
	pub, priv, _ := ed25519.GenerateKey(rand.Reader)
	kp := filepath.Join(dir, "licgen.key")
	if err := os.WriteFile(kp, []byte(base64.StdEncoding.EncodeToString(priv)+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("LICGEN_KEY", kp)
	loaded, err := loadKey()
	if err != nil {
		t.Fatal(err)
	}
	key, err := issue(loaded, "1a2b 3c4d-5e6f-7a8b", "Shop", expiry(time.Date(2026, 12, 5, 0, 0, 0, 0, time.UTC), 3, 0))
	if err != nil {
		t.Fatal(err)
	}
	p, err := lic.Verify(pub, key)
	if err != nil || p.Machine != "1A2B-3C4D-5E6F-7A8B" || p.Expires != "2027-03-05" || p.Customer != "Shop" {
		t.Fatalf("%+v %v", p, err)
	}
	if _, err := os.Stat(filepath.Join(dir, "licenses.log")); err != nil {
		t.Fatal("licenses.log not written")
	}
	if e := expiry(time.Now(), 0, 0); e != "" {
		t.Fatalf("no term must mean no expiry, got %q", e)
	}
	if _, err := issue(loaded, "bad", "", ""); err == nil {
		t.Fatal("bad machine id accepted")
	}
}
