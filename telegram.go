// Reports to Telegram: the owner makes a bot with @BotFather, puts its token and his chat in
// Settings, and the program sends the end-of-shift report (and any summary on request).
// The token lives only in config.json on this computer; the browser never gets it back.
package main

import (
	"encoding/json"
	"errors"
	"io"
	"log"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"
)

// telegramBase is replaced in tests (and by HOOKAHPOS_TELEGRAM_BASE in the test-only portable mode).
var telegramBase = "https://api.telegram.org"

func init() {
	if os.Getenv("HOOKAHPOS_DATA_DIR") != "" {
		if b := os.Getenv("HOOKAHPOS_TELEGRAM_BASE"); b != "" {
			telegramBase = strings.TrimRight(b, "/")
		}
		// test-only: a fake GitHub for the update / rollback screens
		if b := os.Getenv("HOOKAHPOS_GITHUB_BASE"); b != "" {
			b = strings.TrimRight(b, "/")
			releaseAPI = b + "/latest"
			releasesAPI = b + "/all"
		}
	}
}

var (
	tgTokenRe = regexp.MustCompile(`^\d{5,}:[A-Za-z0-9_-]{20,}$`)
	tgChatRe  = regexp.MustCompile(`^(-?\d{3,20}|@[A-Za-z0-9_]{4,})$`)
)

const tgMaxText = 4000 // Telegram's limit is 4096 characters

type tgReply struct {
	OK          bool            `json:"ok"`
	Description string          `json:"description"`
	Result      json.RawMessage `json:"result"`
}

// tgCall performs one Bot API call. Errors never contain the URL (it holds the token).
func tgCall(token, method string, form url.Values) (tgReply, error) {
	var out tgReply
	client := &http.Client{Timeout: 15 * time.Second}
	resp, err := client.PostForm(telegramBase+"/bot"+token+"/"+method, form)
	if err != nil {
		log.Printf("telegram %s: no connection", method)
		return out, errors.New("нет связи с Telegram (проверьте интернет)")
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if json.Unmarshal(body, &out) != nil {
		return out, errors.New("Telegram вернул непонятный ответ")
	}
	return out, nil
}

func (a *app) telegramSettingsHandler(w http.ResponseWriter, r *http.Request) {
	if r.Method == http.MethodGet {
		a.mu.Lock()
		c := a.cfg
		a.mu.Unlock()
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "tokenSet": c.TelegramToken != "", "chat": c.TelegramChat, "configured": c.TelegramToken != "" && c.TelegramChat != ""})
		return
	}
	var req struct {
		Token string `json:"token"` // empty = keep the saved one
		Chat  string `json:"chat"`
		Clear bool   `json:"clear"`
	}
	if !readJSONBody(w, r, &req) {
		return
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	if req.Clear {
		a.cfg.TelegramToken, a.cfg.TelegramChat = "", ""
	} else {
		if tok := strings.TrimSpace(req.Token); tok != "" {
			if !tgTokenRe.MatchString(tok) {
				writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": "Токен выглядит неверно. Он должен быть вида 123456789:AAE… (его выдаёт @BotFather)"})
				return
			}
			a.cfg.TelegramToken = tok
		}
		chat := strings.TrimSpace(req.Chat)
		if chat != "" && !tgChatRe.MatchString(chat) {
			writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": "Chat ID — это число (для группы оно с минусом) или @имя_канала"})
			return
		}
		a.cfg.TelegramChat = chat
	}
	if err := a.saveConfigLocked(); err != nil {
		http.Error(w, "save failed", http.StatusInternalServerError)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "tokenSet": a.cfg.TelegramToken != "", "chat": a.cfg.TelegramChat, "configured": a.cfg.TelegramToken != "" && a.cfg.TelegramChat != ""})
}

// telegramDetectHandler lists the chats that wrote to the bot, so the owner does not have to hunt for a Chat ID.
func (a *app) telegramDetectHandler(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Token string `json:"token"`
	}
	if !readJSONBody(w, r, &req) {
		return
	}
	token := strings.TrimSpace(req.Token)
	if token == "" {
		a.mu.Lock()
		token = a.cfg.TelegramToken
		a.mu.Unlock()
	}
	if !tgTokenRe.MatchString(token) {
		writeJSON(w, http.StatusOK, map[string]any{"ok": false, "error": "Сначала вставьте токен бота"})
		return
	}
	rep, err := tgCall(token, "getUpdates", url.Values{"limit": {"100"}, "timeout": {"0"}})
	if err != nil {
		writeJSON(w, http.StatusOK, map[string]any{"ok": false, "error": err.Error()})
		return
	}
	if !rep.OK {
		writeJSON(w, http.StatusOK, map[string]any{"ok": false, "error": "Telegram: " + rep.Description})
		return
	}
	var updates []struct {
		Message *struct {
			Chat struct {
				ID        int64  `json:"id"`
				Type      string `json:"type"`
				Title     string `json:"title"`
				FirstName string `json:"first_name"`
				LastName  string `json:"last_name"`
				Username  string `json:"username"`
			} `json:"chat"`
		} `json:"message"`
	}
	_ = json.Unmarshal(rep.Result, &updates)
	type chat struct {
		ID   int64  `json:"id"`
		Name string `json:"name"`
	}
	seen := map[int64]bool{}
	chats := []chat{}
	for _, u := range updates {
		if u.Message == nil || seen[u.Message.Chat.ID] {
			continue
		}
		c := u.Message.Chat
		seen[c.ID] = true
		name := strings.TrimSpace(c.Title)
		if name == "" {
			name = strings.TrimSpace(c.FirstName + " " + c.LastName)
		}
		if name == "" {
			name = c.Username
		}
		chats = append(chats, chat{ID: c.ID, Name: name})
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "chats": chats})
}

// sendTelegram sends text to the saved chat.
func (a *app) sendTelegram(text string) error {
	a.mu.Lock()
	token, chat := a.cfg.TelegramToken, a.cfg.TelegramChat
	a.mu.Unlock()
	if token == "" || chat == "" {
		return errors.New("Telegram не настроен")
	}
	if utf8.RuneCountInString(text) > tgMaxText {
		text = string([]rune(text)[:tgMaxText-1]) + "…"
	}
	rep, err := tgCall(token, "sendMessage", url.Values{"chat_id": {chat}, "text": {text}, "disable_web_page_preview": {"true"}})
	if err != nil {
		return err
	}
	if !rep.OK {
		return errors.New("Telegram: " + rep.Description)
	}
	return nil
}

func (a *app) telegramSendHandler(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Text string `json:"text"`
		Test bool   `json:"test"`
	}
	if !readJSONBodyN(w, r, &req, 64<<10) {
		return
	}
	if req.Test {
		req.Text = "✅ HookahPOS: связь с Telegram работает. Сюда будут приходить отчёты."
	}
	if strings.TrimSpace(req.Text) == "" {
		writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": "Пустое сообщение"})
		return
	}
	if err := a.sendTelegram(req.Text); err != nil {
		writeJSON(w, http.StatusOK, map[string]any{"ok": false, "error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}
