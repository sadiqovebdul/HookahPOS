package main

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/subtle"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/json"
	"encoding/pem"
	"errors"
	"log"
	"math/big"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"time"
)

// The phone can count goods on the shelves (camera or Bluetooth scanner) and send the counts to the computer.
// Nothing is written into the shop's data from the phone: the counts wait in phone_inventory.json until a person
// opens "Товары → Инвентаризация" on the computer, looks at the differences and applies them.

// mobileTLSListen is the HTTPS twin of the phone port: browsers allow the camera only on secure pages.
var mobileTLSListen = "0.0.0.0:17833"

const (
	maxPhoneInvItems = 20000
	maxPhoneInvQty   = 1000000
)

var phoneInvIDRe = regexp.MustCompile(`^[A-Za-z0-9_\-]{1,64}$`)

type phoneInv struct {
	Counts  map[string]int `json:"counts"`
	Updated string         `json:"updated"`
	Device  string         `json:"device,omitempty"`
}

func (a *app) phoneInvPath() string { return filepath.Join(a.dir, "phone_inventory.json") }

func (a *app) loadPhoneInv() phoneInv {
	p := phoneInv{Counts: map[string]int{}}
	b, err := os.ReadFile(a.phoneInvPath())
	if err != nil || json.Unmarshal(b, &p) != nil || p.Counts == nil {
		return phoneInv{Counts: map[string]int{}}
	}
	return p
}

func (a *app) savePhoneInv(p phoneInv) error {
	b, err := json.Marshal(p)
	if err != nil {
		return err
	}
	tmp := a.phoneInvPath() + ".tmp"
	if err := os.WriteFile(tmp, b, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, a.phoneInvPath())
}

// mobileAuth checks the throttle, the licence and the secret from the link. It writes the error answer itself.
func (a *app) mobileAuth(w http.ResponseWriter, r *http.Request) bool {
	ip, _, _ := net.SplitHostPort(r.RemoteAddr)
	if a.tooManyFails(ip, false) {
		http.Error(w, "too many attempts, wait a minute", http.StatusTooManyRequests)
		return false
	}
	if !a.licenseActive() {
		writeJSON(w, http.StatusPaymentRequired, map[string]any{"error": "license"})
		return false
	}
	a.mu.Lock()
	token, enabled := a.cfg.MobileToken, a.cfg.MobileEnabled
	a.mu.Unlock()
	got := r.Header.Get("X-Token")
	if !enabled || token == "" || subtle.ConstantTimeCompare([]byte(got), []byte(token)) != 1 {
		a.tooManyFails(ip, true)
		http.Error(w, "forbidden", http.StatusForbidden)
		return false
	}
	return true
}

// mobileInventory: the phone reads (GET) and replaces (POST) the pending counts.
func (a *app) mobileInventory(w http.ResponseWriter, r *http.Request) {
	if !a.mobileAuth(w, r) {
		return
	}
	if r.Method == http.MethodGet {
		writeJSON(w, http.StatusOK, a.loadPhoneInv())
		return
	}
	var req struct {
		Counts map[string]int `json:"counts"`
		Device string         `json:"device"`
	}
	if !readJSONBodyN(w, r, &req, 1<<20) {
		return
	}
	if len(req.Counts) > maxPhoneInvItems {
		http.Error(w, "too many items", http.StatusRequestEntityTooLarge)
		return
	}
	clean := map[string]int{}
	for id, q := range req.Counts {
		if !phoneInvIDRe.MatchString(id) || q < 0 || q > maxPhoneInvQty {
			http.Error(w, "bad item", http.StatusBadRequest)
			return
		}
		clean[id] = q
	}
	dev := req.Device
	if len(dev) > 40 {
		dev = dev[:40]
	}
	p := phoneInv{Counts: clean, Updated: time.Now().Format(time.RFC3339), Device: dev}
	if err := a.savePhoneInv(p); err != nil {
		log.Printf("phone inventory: %v", err)
		http.Error(w, "cannot save", http.StatusInternalServerError)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "n": len(clean)})
}

// phoneInvHandler is the computer's side: read the counts, or clear them after they were applied.
func (a *app) phoneInvHandler(w http.ResponseWriter, r *http.Request) {
	if r.Method == http.MethodGet {
		writeJSON(w, http.StatusOK, a.loadPhoneInv())
		return
	}
	var req struct {
		Clear bool `json:"clear"`
	}
	if !readJSONBody(w, r, &req) {
		return
	}
	if req.Clear {
		if err := os.Remove(a.phoneInvPath()); err != nil && !errors.Is(err, os.ErrNotExist) {
			http.Error(w, "cannot clear", http.StatusInternalServerError)
			return
		}
	}
	writeJSON(w, http.StatusOK, a.loadPhoneInv())
}

// ---------------------------------------------------------------- self-signed certificate for the phone's HTTPS port

func certCovers(c *x509.Certificate, ips []string) bool {
	have := map[string]bool{}
	for _, ip := range c.IPAddresses {
		have[ip.String()] = true
	}
	for _, ip := range ips {
		if !have[ip] {
			return false
		}
	}
	return time.Now().Add(30 * 24 * time.Hour).Before(c.NotAfter)
}

// phoneCert returns the certificate kept in the data folder, creating a new one when it is missing,
// close to expiry, or the computer got another LAN address.
func (a *app) phoneCert() (tls.Certificate, error) {
	crtPath, keyPath := filepath.Join(a.dir, "phone_cert.pem"), filepath.Join(a.dir, "phone_key.pem")
	ips := lanIPs()
	if c, err := tls.LoadX509KeyPair(crtPath, keyPath); err == nil && len(c.Certificate) > 0 {
		if leaf, err := x509.ParseCertificate(c.Certificate[0]); err == nil && certCovers(leaf, ips) {
			return c, nil
		}
	}
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return tls.Certificate{}, err
	}
	serial, _ := rand.Int(rand.Reader, new(big.Int).Lsh(big.NewInt(1), 100))
	tpl := &x509.Certificate{
		SerialNumber: serial,
		Subject:      pkix.Name{CommonName: "HookahPOS phone", Organization: []string{"HookahPOS"}},
		NotBefore:    time.Now().Add(-time.Hour),
		NotAfter:     time.Now().AddDate(5, 0, 0),
		KeyUsage:     x509.KeyUsageDigitalSignature,
		ExtKeyUsage:  []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
		DNSNames:     []string{"localhost"},
		IPAddresses:  []net.IP{net.ParseIP("127.0.0.1")},
	}
	for _, ip := range ips {
		if p := net.ParseIP(ip); p != nil {
			tpl.IPAddresses = append(tpl.IPAddresses, p)
		}
	}
	der, err := x509.CreateCertificate(rand.Reader, tpl, tpl, &key.PublicKey, key)
	if err != nil {
		return tls.Certificate{}, err
	}
	keyDer, err := x509.MarshalECPrivateKey(key)
	if err != nil {
		return tls.Certificate{}, err
	}
	crtPem := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})
	keyPem := pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: keyDer})
	if err := os.WriteFile(crtPath, crtPem, 0o600); err != nil {
		return tls.Certificate{}, err
	}
	if err := os.WriteFile(keyPath, keyPem, 0o600); err != nil {
		return tls.Certificate{}, err
	}
	return tls.X509KeyPair(crtPem, keyPem)
}

// startMobileTLS serves the same phone handler over HTTPS. A failure here is not fatal: the plain phone port keeps working.
func (a *app) startMobileTLS(h http.Handler) {
	cert, err := a.phoneCert()
	if err == nil {
		var ln net.Listener
		ln, err = net.Listen("tcp4", mobileTLSListen)
		if err == nil {
			srv := &http.Server{
				Addr:              ln.Addr().String(),
				Handler:           h,
				TLSConfig:         &tls.Config{Certificates: []tls.Certificate{cert}, MinVersion: tls.VersionTLS12},
				ReadHeaderTimeout: 5 * time.Second,
				ReadTimeout:       30 * time.Second,
				WriteTimeout:      60 * time.Second,
				IdleTimeout:       60 * time.Second,
				ErrorLog:          log.New(discardWriter{}, "", 0), // browsers abort the first handshake of a self-signed certificate: not worth logging
			}
			a.mu.Lock()
			a.mobileTLS = srv
			a.mu.Unlock()
			go func() {
				if e := srv.Serve(tls.NewListener(ln, srv.TLSConfig)); e != nil && !errors.Is(e, http.ErrServerClosed) {
					log.Printf("phone https server: %v", e)
				}
			}()
			return
		}
	}
	a.mu.Lock()
	a.mobileTLSErr = err.Error()
	a.mu.Unlock()
	log.Printf("phone https server: %v", err)
}

type discardWriter struct{}

func (discardWriter) Write(p []byte) (int, error) { return len(p), nil }
