// Package lic holds the license key format shared by HookahPOS and the key generator.
//
// A key is "HP1." + base64url(JSON payload) + "." + base64url(Ed25519 signature of the payload).
// The program only contains the public key, so keys can be made only with the private key
// kept by the owner (licgen.key).
package lic

import (
	"crypto/ed25519"
	"encoding/base64"
	"encoding/json"
	"errors"
	"regexp"
	"strings"
	"time"
)

// Payload is what a key says.
type Payload struct {
	V        int    `json:"v"`
	Machine  string `json:"m"`           // machine ID (XXXX-XXXX-XXXX-XXXX) or "*" for any computer
	Expires  string `json:"e,omitempty"` // last valid day, YYYY-MM-DD; empty = no expiry
	Customer string `json:"c,omitempty"`
	Issued   string `json:"i,omitempty"` // YYYY-MM-DD
	ID       string `json:"id,omitempty"`
}

const (
	Prefix  = "HP1."
	DateFmt = "2006-01-02"
	Any     = "*"
)

var (
	ErrFormat    = errors.New("bad key format")
	ErrSignature = errors.New("bad signature")
)

var machineRe = regexp.MustCompile(`^[0-9A-F]{16}$`)

// NormalizeMachine turns user input into XXXX-XXXX-XXXX-XXXX ("" when it is not a machine ID).
func NormalizeMachine(s string) string {
	s = strings.ToUpper(strings.NewReplacer("-", "", " ", "", "\t", "", "\r", "", "\n", "").Replace(s))
	if !machineRe.MatchString(s) {
		return ""
	}
	return s[0:4] + "-" + s[4:8] + "-" + s[8:12] + "-" + s[12:16]
}

// Sign makes a key string for the payload.
func Sign(priv ed25519.PrivateKey, p Payload) (string, error) {
	p.V = 1
	if p.Machine != Any {
		p.Machine = NormalizeMachine(p.Machine)
		if p.Machine == "" {
			return "", errors.New("bad machine ID")
		}
	}
	raw, err := json.Marshal(p)
	if err != nil {
		return "", err
	}
	sig := ed25519.Sign(priv, raw)
	enc := base64.RawURLEncoding
	return Prefix + enc.EncodeToString(raw) + "." + enc.EncodeToString(sig), nil
}

// Clean removes whitespace/line breaks that appear when a key is pasted from a messenger.
func Clean(key string) string {
	return strings.Join(strings.Fields(key), "")
}

// Verify checks the signature and returns the payload.
func Verify(pub ed25519.PublicKey, key string) (Payload, error) {
	var p Payload
	key = Clean(key)
	if !strings.HasPrefix(key, Prefix) {
		return p, ErrFormat
	}
	parts := strings.Split(strings.TrimPrefix(key, Prefix), ".")
	if len(parts) != 2 {
		return p, ErrFormat
	}
	enc := base64.RawURLEncoding
	raw, err1 := enc.DecodeString(parts[0])
	sig, err2 := enc.DecodeString(parts[1])
	if err1 != nil || err2 != nil || len(sig) != ed25519.SignatureSize {
		return p, ErrFormat
	}
	if len(pub) != ed25519.PublicKeySize || !ed25519.Verify(pub, raw, sig) {
		return p, ErrSignature
	}
	if err := json.Unmarshal(raw, &p); err != nil || p.V != 1 {
		return Payload{}, ErrFormat
	}
	if p.Machine != Any && NormalizeMachine(p.Machine) == "" {
		return Payload{}, ErrFormat
	}
	if p.Expires != "" {
		if _, err := time.Parse(DateFmt, p.Expires); err != nil {
			return Payload{}, ErrFormat
		}
	}
	return p, nil
}

// AddMonths adds calendar months and clamps the day (31 Jan + 1 month = 28/29 Feb).
func AddMonths(d time.Time, n int) time.Time {
	y, m, day := d.Date()
	first := time.Date(y, m+time.Month(n), 1, 0, 0, 0, 0, d.Location())
	last := time.Date(first.Year(), first.Month()+1, 0, 0, 0, 0, 0, d.Location()).Day()
	if day > last {
		day = last
	}
	return time.Date(first.Year(), first.Month(), day, 0, 0, 0, 0, d.Location())
}
