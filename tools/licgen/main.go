// licgen — HookahPOS license key generator (runs on the owner's computer only).
//
// It needs the private key file licgen.key lying next to it. Without that file nobody can
// make keys. Never publish licgen.key (it is in .gitignore).
//
//	licgen                       interactive mode (double-click)
//	licgen -newpair              make a new licgen.key and print the public key (only when starting from scratch!)
//	licgen -machine ID -months 3 [-customer Name]   one key without questions
package main

import (
	"bufio"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"flag"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"time"

	"hookahpos/internal/lic"
)

func exeDir() string {
	if p, err := os.Executable(); err == nil {
		return filepath.Dir(p)
	}
	return "."
}

func keyPath() string {
	if p := os.Getenv("LICGEN_KEY"); p != "" {
		return p
	}
	return filepath.Join(exeDir(), "licgen.key")
}

func loadKey() (ed25519.PrivateKey, error) {
	raw, err := os.ReadFile(keyPath())
	if err != nil {
		return nil, fmt.Errorf("не найден файл ключа %s (он должен лежать рядом с программой)", keyPath())
	}
	b, err := base64.StdEncoding.DecodeString(strings.TrimSpace(string(raw)))
	if err != nil || len(b) != ed25519.PrivateKeySize {
		return nil, fmt.Errorf("файл %s повреждён", keyPath())
	}
	return ed25519.PrivateKey(b), nil
}

func newPair() {
	if _, err := os.Stat(keyPath()); err == nil {
		fmt.Println("Файл", keyPath(), "уже существует — не перезаписываю. Старые ключи перестали бы работать.")
		os.Exit(1)
	}
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		fmt.Println(err)
		os.Exit(1)
	}
	if err := os.WriteFile(keyPath(), []byte(base64.StdEncoding.EncodeToString(priv)+"\n"), 0o600); err != nil {
		fmt.Println(err)
		os.Exit(1)
	}
	fmt.Println("Создан", keyPath())
	fmt.Println("Открытый ключ (для программы):", base64.StdEncoding.EncodeToString(pub))
}

func newID() string {
	b := make([]byte, 6)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

// expiry returns the last valid day for a term in months/days from start ("" = no expiry).
func expiry(start time.Time, months, days int) string {
	switch {
	case months > 0:
		return lic.AddMonths(start, months).Format(lic.DateFmt)
	case days > 0:
		return start.AddDate(0, 0, days).Format(lic.DateFmt)
	}
	return ""
}

func issue(priv ed25519.PrivateKey, machine, customer, expires string) (string, error) {
	key, err := lic.Sign(priv, lic.Payload{Machine: machine, Expires: expires, Customer: customer, Issued: time.Now().Format(lic.DateFmt), ID: newID()})
	if err != nil {
		return "", err
	}
	line := fmt.Sprintf("%s\t%s\t%s\t%s\t%s\n", time.Now().Format("2006-01-02 15:04"), customer, machine, orForever(expires), key)
	if f, err := os.OpenFile(filepath.Join(filepath.Dir(keyPath()), "licenses.log"), os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600); err == nil {
		_, _ = f.WriteString(line)
		_ = f.Close()
	}
	return key, nil
}

func orForever(e string) string {
	if e == "" {
		return "бессрочно"
	}
	return e
}

func copyToClipboard(s string) bool {
	if runtime.GOOS != "windows" {
		return false
	}
	cmd := exec.Command("clip")
	cmd.Stdin = strings.NewReader(s)
	return cmd.Run() == nil
}

func main() {
	newpair := flag.Bool("newpair", false, "создать новую пару ключей")
	machine := flag.String("machine", "", "код компьютера из программы (или * для любого)")
	months := flag.Int("months", 0, "срок в месяцах")
	days := flag.Int("days", 0, "срок в днях")
	until := flag.String("until", "", "действует до даты ГГГГ-ММ-ДД")
	forever := flag.Bool("forever", false, "бессрочно")
	customer := flag.String("customer", "", "имя клиента (для записи)")
	flag.Parse()

	if *newpair {
		newPair()
		return
	}
	priv, err := loadKey()
	if err != nil {
		fmt.Println(err)
		pause()
		os.Exit(1)
	}
	if *machine != "" {
		expires := *until
		if expires == "" && !*forever {
			if *months <= 0 && *days <= 0 {
				fmt.Println("Укажите срок: -months N, -days N, -until ГГГГ-ММ-ДД или -forever")
				os.Exit(2)
			}
			expires = expiry(time.Now(), *months, *days)
		}
		key, err := issue(priv, *machine, *customer, expires)
		if err != nil {
			fmt.Println("Ошибка:", err)
			os.Exit(1)
		}
		fmt.Println(key)
		return
	}
	interactive(priv)
}

var in = bufio.NewReader(os.Stdin)

func ask(prompt string) string {
	fmt.Print(prompt)
	s, _ := in.ReadString('\n')
	return strings.TrimSpace(s)
}

func pause() {
	if os.Getenv("LICGEN_NOPAUSE") == "" {
		ask("\nНажмите Enter, чтобы закрыть окно…")
	}
}

func interactive(priv ed25519.PrivateKey) {
	fmt.Println("HookahPOS — генератор лицензионных ключей")
	fmt.Println("==========================================")
	for {
		fmt.Println()
		var mach string
		for {
			mach = ask("Код компьютера клиента (из программы: Настройки → Лицензия; * — любой компьютер): ")
			if mach == "*" || lic.NormalizeMachine(mach) != "" {
				break
			}
			fmt.Println("  Код должен выглядеть так: 1A2B-3C4D-5E6F-7A8B")
		}
		fmt.Println("\nНа какой срок ключ?")
		fmt.Println("  1) 1 месяц")
		fmt.Println("  2) 3 месяца")
		fmt.Println("  3) 6 месяцев")
		fmt.Println("  4) 1 год")
		fmt.Println("  5) Своё число месяцев")
		fmt.Println("  6) Своё число дней")
		fmt.Println("  7) До конкретной даты")
		fmt.Println("  8) Бессрочно")
		now := time.Now()
		var expires string
		for {
			c := ask("Выбор (1-8): ")
			ok := true
			switch c {
			case "1":
				expires = expiry(now, 1, 0)
			case "2":
				expires = expiry(now, 3, 0)
			case "3":
				expires = expiry(now, 6, 0)
			case "4":
				expires = expiry(now, 12, 0)
			case "5", "6":
				n, err := strconv.Atoi(ask("Сколько: "))
				if err != nil || n <= 0 || n > 1200 {
					fmt.Println("  Введите целое число больше нуля")
					ok = false
				} else if c == "5" {
					expires = expiry(now, n, 0)
				} else {
					expires = expiry(now, 0, n)
				}
			case "7":
				d, err := time.Parse(lic.DateFmt, ask("Дата последнего дня (ГГГГ-ММ-ДД, например 2027-06-30): "))
				if err != nil || d.Before(time.Date(now.Year(), now.Month(), now.Day(), 0, 0, 0, 0, time.UTC)) {
					fmt.Println("  Неверная дата или она уже прошла")
					ok = false
				} else {
					expires = d.Format(lic.DateFmt)
				}
			case "8":
				expires = ""
			default:
				ok = false
			}
			if ok {
				break
			}
		}
		name := ask("Имя клиента / магазин (для вашей записи, можно пропустить): ")
		key, err := issue(priv, mach, name, expires)
		if err != nil {
			fmt.Println("Ошибка:", err)
			continue
		}
		fmt.Println("\nКлюч действует до:", orForever(expires))
		fmt.Println("\n" + key + "\n")
		if copyToClipboard(key) {
			fmt.Println("(ключ скопирован — вставьте его клиенту в мессенджер)")
		}
		fmt.Println("Запись сохранена в licenses.log рядом с программой.")
		if !strings.EqualFold(ask("\nСделать ещё один ключ? (д — да, Enter — выйти): "), "д") {
			break
		}
	}
	pause()
}
