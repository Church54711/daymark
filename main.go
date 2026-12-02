package main

import (
	"context"
	"embed"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io/fs"
	"log"
	"mime"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"time"
)

//go:embed web
var appFiles embed.FS

type hostRuntime struct {
	URL      string `json:"url"`
	Origin   string `json:"origin"`
	SyncPort int    `json:"syncPort"`
}

func defaultHostDir() string {
	dir := os.Getenv("LOCALAPPDATA")
	if dir == "" {
		dir, _ = os.UserConfigDir()
	}
	return filepath.Join(dir, "TinaBudget")
}

func main() {
	if len(os.Args) > 1 && os.Args[1] == "-mcp" {
		if err := runAgentMCP(os.Args[2:]); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		return
	}
	if err := runHost(); err != nil {
		if errors.Is(err, errRecoveryDeclined) {
			return
		}
		fmt.Fprintln(os.Stderr, err)
		if len(os.Args) == 1 {
			showHostError(err)
		}
		os.Exit(1)
	}
}

func runHost() error {
	dir := flag.String("data-dir", defaultHostDir(), "directory for this ledger and its credentials")
	port := flag.Int("port", 47831, "local Windows app port (0 selects a free port)")
	syncPort := flag.Int("sync-port", 47832, "HTTPS device sync port (0 selects a free port)")
	syncBind := flag.String("sync-bind", "", "address for explicitly enabled phone sync (headless default 127.0.0.1)")
	noOpen := flag.Bool("no-open", false, "serve without opening the app window")
	recoverLedger := flag.Bool("recover-ledger", false, "restore the previous local save only if the current ledger is unreadable")
	printURL := flag.Bool("print-url", false, "print the private desktop launch URL to this terminal")
	flag.Parse()
	if *syncBind == "" {
		if *noOpen {
			*syncBind = "127.0.0.1"
		} else {
			*syncBind = "0.0.0.0"
		}
	}
	if ip := net.ParseIP(*syncBind); ip == nil || ip.To4() == nil {
		return errors.New("sync-bind must be an IPv4 address")
	}
	if *port < 0 || *port > 65535 || *syncPort < 0 || *syncPort > 65535 {
		return errors.New("ports must be in the range 0..65535")
	}
	profile, err := filepath.Abs(*dir)
	if err != nil {
		return err
	}
	if err = os.MkdirAll(profile, 0700); err != nil {
		return err
	}
	guard, err := os.OpenFile(filepath.Join(profile, "host.lock"), os.O_CREATE|os.O_RDWR, 0600)
	if err != nil {
		return err
	}
	defer guard.Close()
	infoPath := filepath.Join(profile, "runtime.json")
	if err = acquireHostLock(guard); err != nil {
		// The per-profile lock prevents competing writes, even if an instance
		// was started on a different port. Open its existing window on relaunch.
		for attempt := 0; attempt < 20; attempt++ {
			var previous hostRuntime
			if b, e := os.ReadFile(infoPath); e == nil && json.Unmarshal(b, &previous) == nil && safeLaunchURL(previous.URL) {
				if *printURL {
					fmt.Println(previous.URL)
				}
				if !*noOpen {
					return openAppWindow(profile, previous.URL)
				}
				return errors.New("this ledger is already open")
			}
			time.Sleep(100 * time.Millisecond)
		}
		return fmt.Errorf("cannot acquire this ledger's file lock: %w", err)
	}
	if err = os.Remove(infoPath); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	var askRecovery func(string) bool
	if !*noOpen {
		askRecovery = confirmLedgerRecovery
	}
	st, err := openOrRecoverLedger(profile, *recoverLedger, askRecovery)
	if err != nil {
		return err
	}
	identity, pin, err := hostCertificate(profile)
	if err != nil {
		return fmt.Errorf("cannot unlock the sync identity: %w", err)
	}
	desktop, err := net.Listen("tcp4", net.JoinHostPort("127.0.0.1", strconv.Itoa(*port)))
	if err != nil {
		return fmt.Errorf("cannot open the Windows app port: %w", err)
	}
	defer desktop.Close()
	_ = mime.AddExtensionType(".mjs", "text/javascript; charset=utf-8")
	webFS, err := fs.Sub(appFiles, "web")
	if err != nil {
		return err
	}
	ai := http.NewServeMux()
	registerAI(ai, profile)
	registerPlaid(ai, profile)
	files := http.FileServer(http.FS(webFS))
	quit, stop := signal.NotifyContext(context.Background(), os.Interrupt)
	defer stop()
	h := &financeHost{store: st, dataDir: profile, desktopAddr: desktop.Addr().String(), fingerprint: pin, ticket: randomToken(), session: randomToken(), assets: files, ai: ai, quit: stop}
	h.syncService = &deviceListener{store: st, bind: *syncBind, port: *syncPort, handler: h.handler(false), cert: identity}
	defer h.syncService.close()
	if st.data.SyncEnabled {
		if err = h.syncService.set(true); err != nil {
			log.Print(err)
		}
	}
	_, mobilePort := h.syncService.addresses()
	appURL := "http://" + h.desktopAddr + "/#ticket=" + h.ticket
	meta, err := json.Marshal(hostRuntime{URL: appURL, Origin: "http://" + h.desktopAddr, SyncPort: mobilePort})
	if err != nil {
		return err
	}
	if err = writePrivateAtomic(infoPath, meta); err != nil {
		return err
	}
	defer os.Remove(infoPath)

	localServer := newHostHTTP(h.handler(true))
	netErr := make(chan error, 2)
	go func() { netErr <- localServer.Serve(desktop) }()
	if *printURL {
		fmt.Println(appURL)
	}
	if !*noOpen {
		tray, err := startHostTray(func() {
			if err := openAppWindow(profile, appURL); err != nil {
				showHostError(err)
			}
		}, stop)
		if err == nil {
			defer tray()
		} else {
			log.Printf("The notification icon is unavailable: %v", err)
		}
		if err = openAppWindow(profile, appURL); err != nil {
			return fmt.Errorf("cannot open the Windows app window: %w", err)
		}
	}
	select {
	case err = <-netErr:
		if !errors.Is(err, http.ErrServerClosed) {
			return err
		}
	case <-quit.Done():
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	return localServer.Shutdown(ctx)
}

func safeLaunchURL(raw string) bool {
	u, err := url.Parse(raw)
	return err == nil && u.Scheme == "http" && u.Hostname() == "127.0.0.1" && u.User == nil && strings.HasPrefix(u.Fragment, "ticket=")
}

func openAppWindow(profile, appURL string) error {
	if !safeLaunchURL(appURL) {
		return errors.New("invalid desktop app URL")
	}
	if runtime.GOOS == "windows" {
		for _, prefix := range []string{os.Getenv("ProgramFiles(x86)"), os.Getenv("ProgramFiles"), os.Getenv("LOCALAPPDATA")} {
			edge := filepath.Join(prefix, "Microsoft", "Edge", "Application", "msedge.exe")
			if _, err := os.Stat(edge); err == nil {
				cmd := exec.Command(edge, "--no-first-run", "--no-default-browser-check", "--user-data-dir="+filepath.Join(profile, "Window"), "--app="+appURL)
				if err = cmd.Start(); err == nil {
					return cmd.Process.Release()
				}
			}
		}
		cmd := exec.Command("rundll32.exe", "url.dll,FileProtocolHandler", appURL)
		if err := cmd.Start(); err != nil {
			return err
		}
		return cmd.Process.Release()
	}
	cmd := exec.Command("xdg-open", appURL)
	if runtime.GOOS == "darwin" {
		cmd = exec.Command("open", appURL)
	}
	if err := cmd.Start(); err != nil {
		return err
	}
	return cmd.Process.Release()
}
