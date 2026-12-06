// Reports to WhatsApp through the official WhatsApp Business Cloud API (Meta). The owner creates a
// WhatsApp Business app at developers.facebook.com, puts the access token, the phone number ID and his own
// number in Settings; the program then sends the end-of-shift report by itself.
// Free-form text only works inside the 24 hours after the owner last wrote to the business number, so the
// program falls back to an approved message template (one {{1}} variable) when the text is refused.
// The token lives only in config.json on this computer; the browser never gets it back.
package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"
)

// whatsappBase is replaced in tests (and by HOOKAHPOS_WHATSAPP_BASE in the test-only portable mode).
var whatsappBase = "https://graph.facebook.com/v23.0"

func init() {
	if os.Getenv("HOOKAHPOS_DATA_DIR") != "" {
		if b := os.Getenv("HOOKAHPOS_WHATSAPP_BASE"); b != "" {
			whatsappBase = strings.TrimRight(b, "/")
		}
	}
}

var (
	waTokenRe    = regexp.MustCompile(`^[A-Za-z0-9_|.\-]{20,700}$`)
	waPhoneIDRe  = regexp.MustCompile(`^\d{8,20}$`)
	waToRe       = regexp.MustCompile(`^\+\d{8,15}$`)
	waTemplateRe = regexp.MustCompile(`^[a-z0-9_]{1,200}$`)
	waLangRe     = regexp.MustCompile(`^[a-z]{2,3}(_[A-Z]{2})?$`)
	waSpacesRe   = regexp.MustCompile(` {2,}`)
)

const (
	waMaxText  = 3800 // the limit of a text message is 4096 characters
	waMaxParam = 900  // a template variable may hold at most 1024 characters
)

type waError struct {
	Code    int
	Message string
}

func (e *waError) Error() string { return "WhatsApp: " + e.Message }

// waSend posts one message. Errors never contain the token.
func waSend(token, phoneID string, payload map[string]any) error {
	body, _ := json.Marshal(payload)
	req, _ := http.NewRequest(http.MethodPost, whatsappBase+"/"+phoneID+"/messages", bytes.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+token)
	resp, err := (&http.Client{Timeout: 20 * time.Second}).Do(req)
	if err != nil {
		log.Printf("whatsapp: no connection")
		return errors.New("нет связи с WhatsApp (проверьте интернет)")
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if resp.StatusCode >= 200 && resp.StatusCode < 300 {
		return nil
	}
	var e struct {
		Error struct {
			Message   string `json:"message"`
			Code      int    `json:"code"`
			ErrorData struct {
				Details string `json:"details"`
			} `json:"error_data"`
		} `json:"error"`
	}
	if json.Unmarshal(raw, &e) != nil || e.Error.Message == "" {
		return &waError{Message: fmt.Sprintf("ответ %d", resp.StatusCode)}
	}
	msg := e.Error.Message
	if d := e.Error.ErrorData.Details; d != "" && d != msg {
		msg += " (" + d + ")"
	}
	return &waError{Code: e.Error.Code, Message: msg}
}

// waTemplateText makes the report fit one template variable: no line breaks, tabs or long runs of spaces.
func waTemplateText(text string) string {
	t := strings.NewReplacer("\r\n", " | ", "\n", " | ", "\r", " | ", "\t", " ").Replace(text)
	t = strings.ReplaceAll(t, " |  | ", " | ")
	t = strings.TrimSpace(waSpacesRe.ReplaceAllString(t, " "))
	if utf8.RuneCountInString(t) > waMaxParam {
		t = string([]rune(t)[:waMaxParam-1]) + "…"
	}
	return t
}

// sendWhatsApp sends text to the saved number: as plain text, or through the template when the text is refused.
func (a *app) sendWhatsApp(text string) error {
	a.mu.Lock()
	token, phoneID, to, tpl, lang := a.cfg.WhatsappToken, a.cfg.WhatsappPhoneID, a.cfg.WhatsappTo, a.cfg.WhatsappTemplate, a.cfg.WhatsappLang
	a.mu.Unlock()
	if token == "" || phoneID == "" || to == "" {
		return errors.New("WhatsApp не настроен")
	}
	plain := text
	if utf8.RuneCountInString(plain) > waMaxText {
		plain = string([]rune(plain)[:waMaxText-1]) + "…"
	}
	err := waSend(token, phoneID, map[string]any{
		"messaging_product": "whatsapp", "recipient_type": "individual", "to": to,
		"type": "text", "text": map[string]any{"preview_url": false, "body": plain},
	})
	var we *waError
	if err == nil || !errors.As(err, &we) || tpl == "" {
		return err // sent, or a connection problem, or no template to fall back to
	}
	if lang == "" {
		lang = "ru"
	}
	terr := waSend(token, phoneID, map[string]any{
		"messaging_product": "whatsapp", "to": to, "type": "template",
		"template": map[string]any{
			"name": tpl, "language": map[string]any{"code": lang},
			"components": []any{map[string]any{"type": "body", "parameters": []any{map[string]any{"type": "text", "text": waTemplateText(text)}}}},
		},
	})
	if terr != nil {
		return fmt.Errorf("%v; шаблон: %v", err, terr)
	}
	return nil
}

func (a *app) waStatusLocked() map[string]any {
	c := a.cfg
	lang := c.WhatsappLang
	if lang == "" {
		lang = "ru"
	}
	return map[string]any{"ok": true, "tokenSet": c.WhatsappToken != "", "phoneId": c.WhatsappPhoneID, "to": c.WhatsappTo,
		"template": c.WhatsappTemplate, "lang": lang, "configured": c.WhatsappToken != "" && c.WhatsappPhoneID != "" && c.WhatsappTo != ""}
}

// normalizePhone turns "+994 55 123-45-67" / "0099455…" into "+99455…" ("" when it is not a phone number).
func normalizePhone(s string) string {
	s = strings.TrimSpace(s)
	plus := strings.HasPrefix(s, "+")
	digits := strings.Map(func(r rune) rune {
		if r >= '0' && r <= '9' {
			return r
		}
		return -1
	}, s)
	if !plus && strings.HasPrefix(digits, "00") {
		digits = digits[2:]
	}
	p := "+" + digits
	if !waToRe.MatchString(p) {
		return ""
	}
	return p
}

func (a *app) whatsappSettingsHandler(w http.ResponseWriter, r *http.Request) {
	if r.Method == http.MethodGet {
		a.mu.Lock()
		out := a.waStatusLocked()
		a.mu.Unlock()
		writeJSON(w, http.StatusOK, out)
		return
	}
	var req struct {
		Token    string `json:"token"` // empty = keep the saved one
		PhoneID  string `json:"phoneId"`
		To       string `json:"to"`
		Template string `json:"template"`
		Lang     string `json:"lang"`
		Clear    bool   `json:"clear"`
	}
	if !readJSONBody(w, r, &req) {
		return
	}
	bad := func(msg string) { writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": msg}) }
	a.mu.Lock()
	defer a.mu.Unlock()
	if req.Clear {
		a.cfg.WhatsappToken, a.cfg.WhatsappPhoneID, a.cfg.WhatsappTo, a.cfg.WhatsappTemplate, a.cfg.WhatsappLang = "", "", "", "", ""
	} else {
		if tok := strings.TrimSpace(req.Token); tok != "" {
			if !waTokenRe.MatchString(tok) {
				bad("Токен выглядит неверно. Это длинный код доступа из Meta (начинается с EAA…)")
				return
			}
			a.cfg.WhatsappToken = tok
		}
		pid := strings.TrimSpace(req.PhoneID)
		if pid != "" && !waPhoneIDRe.MatchString(pid) {
			bad("Phone number ID — это число из 15–16 цифр (не сам номер телефона)")
			return
		}
		to := strings.TrimSpace(req.To)
		if to != "" {
			if to = normalizePhone(to); to == "" {
				bad("Номер получателя: с кодом страны, например +994501234567")
				return
			}
		}
		tpl := strings.TrimSpace(req.Template)
		if tpl != "" && !waTemplateRe.MatchString(tpl) {
			bad("Имя шаблона: только строчные латинские буквы, цифры и _ (например shift_report)")
			return
		}
		lang := strings.TrimSpace(req.Lang)
		if lang != "" && !waLangRe.MatchString(lang) {
			bad("Язык шаблона: код вроде ru, az или en_US")
			return
		}
		a.cfg.WhatsappPhoneID, a.cfg.WhatsappTo, a.cfg.WhatsappTemplate, a.cfg.WhatsappLang = pid, to, tpl, lang
	}
	if err := a.saveConfigLocked(); err != nil {
		http.Error(w, "save failed", http.StatusInternalServerError)
		return
	}
	writeJSON(w, http.StatusOK, a.waStatusLocked())
}

func (a *app) whatsappSendHandler(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Text string `json:"text"`
		Test bool   `json:"test"`
	}
	if !readJSONBodyN(w, r, &req, 64<<10) {
		return
	}
	if req.Test {
		req.Text = "✅ HookahPOS: связь с WhatsApp работает. Сюда будут приходить отчёты."
	}
	if strings.TrimSpace(req.Text) == "" {
		writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": "Пустое сообщение"})
		return
	}
	if err := a.sendWhatsApp(req.Text); err != nil {
		writeJSON(w, http.StatusOK, map[string]any{"ok": false, "error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}
