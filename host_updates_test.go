package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

type updateRoundTrip func(*http.Request) (*http.Response, error)

func (f updateRoundTrip) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

const testUpdateVersion = "999.10.2"
const testUpdatePayload = "inert setup fixture"

func testRelease(version string) githubRelease {
	name := "Daymark-Setup-" + version + "-x64.exe"
	return githubRelease{Tag: "v" + version, Assets: []releaseAsset{{
		Name: name, URL: releaseAssetBase + "v" + version + "/" + name, State: "uploaded",
		Size: int64(len(testUpdatePayload)), Digest: fmt.Sprintf("sha256:%x", sha256.Sum256([]byte(testUpdatePayload))),
	}}}
}

func updateResponse(status int, body string) *http.Response {
	return &http.Response{StatusCode: status, Header: make(http.Header), ContentLength: -1, Body: io.NopCloser(strings.NewReader(body))}
}

func releaseResponse(t *testing.T, version string) *http.Response {
	t.Helper()
	raw, err := json.Marshal(testRelease(version))
	if err != nil {
		t.Fatal(err)
	}
	return updateResponse(200, string(raw))
}

func TestUpdateValidatesOfficialStableRelease(t *testing.T) {
	for name, mutate := range map[string]func(*githubRelease){
		"no prefix":     func(r *githubRelease) { r.Tag = "2.0.0" },
		"draft":         func(r *githubRelease) { r.Draft = true },
		"prerelease":    func(r *githubRelease) { r.Prerelease = true },
		"asset absent":  func(r *githubRelease) { r.Assets = nil },
		"duplicate":     func(r *githubRelease) { r.Assets = append(r.Assets, r.Assets[0]) },
		"unpublished":   func(r *githubRelease) { r.Assets[0].State = "starter" },
		"wrong name":    func(r *githubRelease) { r.Assets[0].Name = "Daymark.exe" },
		"wrong version": func(r *githubRelease) { r.Assets[0].URL = strings.Replace(r.Assets[0].URL, "v2.0.0", "v3.0.0", 1) },
		"other repository": func(r *githubRelease) {
			r.Assets[0].URL = strings.Replace(r.Assets[0].URL, "Church54711", "Example", 1)
		},
		"arbitrary host":    func(r *githubRelease) { r.Assets[0].URL = "https://example.com/setup.exe" },
		"query":             func(r *githubRelease) { r.Assets[0].URL += "?redirect=https://example.com" },
		"empty file":        func(r *githubRelease) { r.Assets[0].Size = 0 },
		"oversized":         func(r *githubRelease) { r.Assets[0].Size = maxSetupSize + 1 },
		"missing digest":    func(r *githubRelease) { r.Assets[0].Digest = "" },
		"wrong algorithm":   func(r *githubRelease) { r.Assets[0].Digest = strings.Replace(r.Assets[0].Digest, "sha256", "sha1", 1) },
		"incomplete digest": func(r *githubRelease) { r.Assets[0].Digest = "sha256:abcd" },
	} {
		t.Run(name, func(t *testing.T) {
			r := testRelease("2.0.0")
			mutate(&r)
			if _, err := validateRelease(r); err == nil {
				t.Fatal("accepted invalid release")
			}
		})
	}
	for _, version := range []string{"", "1.0", "01.0.0", "1.0.01", "1.2.3.4", "1.0.0-rc1", "1.0.1+build", "+1.0.0", "../../x", "18446744073709551616.0.1"} {
		if _, err := validateRelease(testRelease(version)); err == nil {
			t.Fatalf("accepted tag %q", version)
		}
	}
	for _, pair := range [][3]string{{"1.9.99", "1.10.0", "available"}, {"2.0.0", "1.99.99", "current"}, {"1.0.9", "1.0.10", "available"}, {"1.2.0", "1.2.0", "current"}} {
		r, err := validateRelease(testRelease(pair[1]))
		if err != nil || r.status(pair[0]).State != pair[2] {
			t.Fatal(pair, err)
		}
	}
}

func TestUpdateInstallIntegrityRetryAndLocalStatus(t *testing.T) {
	h := importTestHost(t)
	h.dataDir = t.TempDir()
	body := "wrong setup fixture"
	const cdn = "https://release-assets.githubusercontent.com/github-production-release-asset/path?sig=fixture"
	meta, downloads, redirects, launches, stops := 0, 0, 0, 0, 0
	failLaunch := true
	h.updates.transport = updateRoundTrip(func(req *http.Request) (*http.Response, error) {
		if req.Header.Get("Authorization") != "" || req.Header.Get("Cookie") != "" {
			t.Fatal("sent local credentials")
		}
		switch req.URL.String() {
		case latestReleaseURL:
			meta++
			return releaseResponse(t, testUpdateVersion), nil
		case testRelease(testUpdateVersion).Assets[0].URL:
			downloads++
			resp := updateResponse(302, "")
			resp.Header.Set("Location", cdn)
			return resp, nil
		case cdn:
			redirects++
			if req.Header.Get("Referer") != "" {
				t.Fatal("forwarded a download URL")
			}
			return updateResponse(200, body), nil
		default:
			t.Fatal("unexpected request", req.URL)
			return nil, errors.New("unexpected request")
		}
	})
	dir := filepath.Join(h.dataDir, "update-downloads")
	h.updates.launch = func(path string) error {
		got, err := os.ReadFile(path)
		if err != nil || string(got) != testUpdatePayload || path != filepath.Join(dir, "Daymark-Setup-x64.exe") {
			t.Fatal("incorrect staged setup", err)
		}
		if runtime.GOOS == "windows" {
			zone, err := os.ReadFile(path + ":Zone.Identifier")
			want := "[ZoneTransfer]\r\nZoneId=3\r\nHostUrl=" + testRelease(testUpdateVersion).Assets[0].URL + "\r\n"
			if err != nil || string(zone) != want {
				t.Fatal("missing Internet zone after atomic rename", err)
			}
		}
		launches++
		if failLaunch {
			return errors.New("shell declined")
		}
		return nil
	}
	post := func(version string, want int) {
		importHandlerCall(t, h, "POST", "/api/updates/install", map[string]string{"version": version}, want)
	}
	state := func(method, path, want, version string) {
		t.Helper()
		w := importHandlerCall(t, h, method, path, nil, 200)
		var got updateStatus
		if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil || got.CurrentVersion != installedVersion || got.LatestVersion != version || got.State != want {
			t.Fatal(got, err)
		}
	}
	state("GET", "/api/updates", "idle", "")
	post(testUpdateVersion, 409)
	if meta+downloads != 0 {
		t.Fatal("implicit network call")
	}
	state("POST", "/api/updates/check", "available", testUpdateVersion)
	state("GET", "/api/updates", "available", testUpdateVersion)
	post("999.99.99", 409)
	importHandlerCall(t, h, "POST", "/api/updates/install", map[string]string{"version": testUpdateVersion, "url": "https://example.com/file.exe"}, 400)
	if meta != 1 || downloads != 0 {
		t.Fatal("unconfirmed update fetched")
	}
	for _, corrupt := range []string{"short", strings.Repeat("z", len(testUpdatePayload)), testUpdatePayload + "!"} {
		body = corrupt
		post(testUpdateVersion, 502)
		files, err := os.ReadDir(dir)
		if err != nil || len(files) != 0 || launches != 0 {
			t.Fatal("kept or launched bad payload", files, err)
		}
	}
	body = testUpdatePayload
	post(testUpdateVersion, 502)
	if launches != 1 || h.updates.started {
		t.Fatal("failed opener marked started")
	}
	failLaunch = false
	rec := httptest.NewRecorder()
	h.quit = func() {
		stops++
		if !rec.Flushed || rec.Code != 200 || !strings.Contains(rec.Body.String(), `"started":true`) {
			t.Fatal("host stopped before response flush")
		}
	}
	req := httptest.NewRequest("POST", "/api/updates/install", strings.NewReader(`{"version":"`+testUpdateVersion+`"}`))
	req.Host = h.desktopAddr
	req.Header.Set("Authorization", "Bearer "+h.session)
	req.Header.Set("Content-Type", "application/json")
	h.handler(true).ServeHTTP(rec, req)
	post(testUpdateVersion, 409)
	importHandlerCall(t, h, "POST", "/api/updates/check", nil, 409)
	files, err := os.ReadDir(dir)
	if err != nil || len(files) != 1 || launches != 2 || stops != 1 || meta != 1 || downloads != 5 || redirects != downloads {
		t.Fatal(files, launches, stops, meta, downloads, redirects, err)
	}
}

func TestUpdateRejectsUnexpectedRedirects(t *testing.T) {
	for _, target := range []string{"http://release-assets.githubusercontent.com/file", "https://release-assets.githubusercontent.com.evil.test/file", "https://user@release-assets.githubusercontent.com/file", "https://release-assets.githubusercontent.com:9443/file", "https://release-assets.githubusercontent.com/file#frag", "https://github.com/other/project/asset", "https://127.0.0.1/asset"} {
		calls := 0
		u := hostUpdater{transport: updateRoundTrip(func(req *http.Request) (*http.Response, error) {
			calls++
			resp := updateResponse(302, "")
			resp.Header.Set("Location", target)
			return resp, nil
		})}
		_, err := u.get(context.Background(), testRelease("1.0.0").Assets[0].URL, false)
		if err == nil || calls != 1 {
			t.Fatal("followed disallowed redirect", target, calls)
		}
	}
	hops := 0
	u := hostUpdater{transport: updateRoundTrip(func(req *http.Request) (*http.Response, error) {
		hops++
		resp := updateResponse(302, "")
		resp.Header.Set("Location", fmt.Sprintf("https://release-assets.githubusercontent.com/asset/%d", hops))
		return resp, nil
	})}
	if _, err := u.check(context.Background()); err == nil || hops != 1 {
		t.Fatal("redirected metadata")
	}
	hops = 0
	if _, err := u.get(context.Background(), testRelease("1.0.0").Assets[0].URL, false); err == nil || hops != 4 {
		t.Fatal("unbounded redirects", hops)
	}
}

func TestUpdateConcurrencyAndInvalidation(t *testing.T) {
	h := importTestHost(t)
	waiting, release := make(chan struct{}), make(chan struct{})
	h.updates.transport = updateRoundTrip(func(req *http.Request) (*http.Response, error) {
		close(waiting)
		<-release
		return releaseResponse(t, testUpdateVersion), nil
	})
	done := make(chan struct{})
	go func() {
		defer close(done)
		importHandlerCall(t, h, "POST", "/api/updates/check", nil, 200)
	}()
	<-waiting
	importHandlerCall(t, h, "GET", "/api/updates", nil, 200)
	importHandlerCall(t, h, "POST", "/api/updates/check", nil, 409)
	post := func(want int) {
		importHandlerCall(t, h, "POST", "/api/updates/install", map[string]string{"version": testUpdateVersion}, want)
	}
	post(409)
	close(release)
	<-done
	for _, failure := range []*http.Response{updateResponse(429, ""), updateResponse(200, "{}{}"), updateResponse(200, strings.Repeat(" ", (1<<20)+1))} {
		h.updates.transport = updateRoundTrip(func(*http.Request) (*http.Response, error) { return failure, nil })
		importHandlerCall(t, h, "POST", "/api/updates/check", nil, 502)
		post(409)
		if got := h.updates.cached(); got.version != "" {
			t.Fatal("stale release remained installable")
		}
	}
	h.updates.transport = updateRoundTrip(func(*http.Request) (*http.Response, error) { return releaseResponse(t, installedVersion), nil })
	importHandlerCall(t, h, "POST", "/api/updates/check", nil, 200)
	importHandlerCall(t, h, "POST", "/api/updates/install", map[string]string{"version": installedVersion}, 409)
}

func TestUpdateEndpointsRequireDesktopSession(t *testing.T) {
	h := importTestHost(t)
	h.store.data.Devices["fixture"] = pairedDevice{TokenDigest: tokenDigest("phone")}
	h.store.data.AgentToken = "agent"
	h.updates.transport = updateRoundTrip(func(*http.Request) (*http.Response, error) {
		t.Fatal("unauthorized network access")
		return nil, errors.New("unexpected")
	})
	for _, ep := range [][2]string{{"GET", "/api/updates"}, {"POST", "/api/updates/check"}, {"POST", "/api/updates/install"}} {
		for _, actor := range []string{"anonymous", "cross-site", "read", "write", "phone"} {
			desktop := actor != "phone"
			req := httptest.NewRequest(ep[0], "http://"+h.desktopAddr+ep[1], bytes.NewBufferString("{}"))
			want := 403
			switch actor {
			case "anonymous":
				want = 401
			case "cross-site":
				req.Header.Set("Origin", "https://example.org")
				req.Header.Set("Authorization", "Bearer "+h.session)
			case "read", "write":
				h.store.data.AgentScope = actor
				req.Header.Set("Authorization", "Bearer agent")
			case "phone":
				req = httptest.NewRequest(ep[0], "https://127.0.0.1:47832"+ep[1], nil)
				req = req.WithContext(context.WithValue(req.Context(), http.LocalAddrContextKey, &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1), Port: 47832}))
				req.RemoteAddr = "127.0.0.1:48777"
				req.Header.Set("Authorization", "Bearer phone")
			}
			w := httptest.NewRecorder()
			h.handler(desktop).ServeHTTP(w, req)
			if w.Code != want {
				t.Fatal(ep, actor, w.Code, w.Body)
			}
			if actor == "phone" && !strings.Contains(w.Body.String(), "requires the Windows app") {
				t.Fatal("device fixture did not reach role gate", w.Body)
			}
		}
	}
}

func TestUpdateBlocksDuplicateInstallAndRetriesInterruptedDownload(t *testing.T) {
	h := importTestHost(t)
	h.dataDir = t.TempDir()
	h.updates.transport = updateRoundTrip(func(*http.Request) (*http.Response, error) {
		return releaseResponse(t, testUpdateVersion), nil
	})
	importHandlerCall(t, h, "POST", "/api/updates/check", nil, 200)
	dir := filepath.Join(h.dataDir, "update-downloads")
	if err := os.Mkdir(dir, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "Daymark-Setup.partial"), []byte("old interrupted download"), 0600); err != nil {
		t.Fatal(err)
	}
	opening, proceed, done := make(chan struct{}), make(chan struct{}), make(chan struct{})
	h.updates.launch = func(string) error { close(opening); <-proceed; return nil }
	post := func(want int) {
		importHandlerCall(t, h, "POST", "/api/updates/install", map[string]string{"version": testUpdateVersion}, want)
	}
	h.updates.transport = updateRoundTrip(func(*http.Request) (*http.Response, error) {
		resp := updateResponse(200, testUpdatePayload)
		resp.ContentLength = int64(len(testUpdatePayload)) + 1
		return resp, nil
	})
	post(502)
	h.updates.transport = updateRoundTrip(func(*http.Request) (*http.Response, error) { return updateResponse(200, testUpdatePayload), nil })
	go func() { defer close(done); post(200) }()
	<-opening
	post(409)
	importHandlerCall(t, h, "POST", "/api/updates/check", nil, 409)
	importHandlerCall(t, h, "GET", "/api/updates", nil, 200)
	close(proceed)
	<-done
	files, err := os.ReadDir(dir)
	if err != nil || len(files) != 1 || files[0].Name() != "Daymark-Setup-x64.exe" {
		t.Fatal("unexpected staging files", files, err)
	}
}

func TestUpdateCanceledRequestKeepsHostRunning(t *testing.T) {
	h := importTestHost(t)
	h.dataDir = t.TempDir()
	h.updates.launch = func(string) error { t.Fatal("canceled download launched"); return nil }
	h.quit = func() { t.Fatal("canceled download stopped host") }
	h.updates.transport = updateRoundTrip(func(*http.Request) (*http.Response, error) { return releaseResponse(t, testUpdateVersion), nil })
	importHandlerCall(t, h, "POST", "/api/updates/check", nil, 200)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	h.updates.transport = updateRoundTrip(func(*http.Request) (*http.Response, error) {
		cancel()
		return updateResponse(200, testUpdatePayload), nil
	})
	req := httptest.NewRequest("POST", "/api/updates/install", strings.NewReader(`{"version":"`+testUpdateVersion+`"}`)).WithContext(ctx)
	req.Host = h.desktopAddr
	req.Header.Set("Authorization", "Bearer "+h.session)
	req.Header.Set("Content-Type", "application/json")
	w := httptest.NewRecorder()
	h.handler(true).ServeHTTP(w, req)
	if w.Code != 502 || h.updates.started {
		t.Fatal(w.Code, w.Body)
	}
	if _, err := os.Stat(filepath.Join(h.dataDir, "update-downloads", "Daymark-Setup-x64.exe")); !os.IsNotExist(err) {
		t.Fatal("canceled installer staged", err)
	}
}
