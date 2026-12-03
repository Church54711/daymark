package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	_ "embed"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	latestReleaseURL = "https://api.github.com/repos/Church54711/daymark/releases/latest"
	releaseAssetBase = "https://github.com/Church54711/daymark/releases/download/"
	maxSetupSize     = 128 << 20
)

//go:embed package.json
var daymarkManifest []byte

var installedVersion = func() string {
	var manifest struct{ Version string }
	if err := json.Unmarshal(daymarkManifest, &manifest); err != nil {
		panic(err)
	}
	if _, ok := stableVersion(manifest.Version); !ok {
		panic("package.json must identify a stable numeric Daymark version")
	}
	return manifest.Version
}()

func stableVersion(value string) ([3]uint64, bool) {
	var result [3]uint64
	parts := strings.Split(value, ".")
	if len(parts) != len(result) {
		return result, false
	}
	for i, part := range parts {
		if part == "" || (len(part) > 1 && part[0] == '0') || strings.Trim(part, "0123456789") != "" {
			return result, false
		}
		v, err := strconv.ParseUint(part, 10, 64)
		if err != nil {
			return result, false
		}
		result[i] = v
	}
	return result, true
}

type releaseAsset struct {
	Name   string `json:"name"`
	URL    string `json:"browser_download_url"`
	State  string `json:"state"`
	Digest string `json:"digest"`
	Size   int64  `json:"size"`
}

type githubRelease struct {
	Tag        string         `json:"tag_name"`
	Draft      bool           `json:"draft"`
	Prerelease bool           `json:"prerelease"`
	Assets     []releaseAsset `json:"assets"`
}

type checkedRelease struct {
	version string
	url     string
	size    int64
	sum     [sha256.Size]byte
}

func validateRelease(r githubRelease) (checkedRelease, error) {
	version, prefixed := strings.CutPrefix(r.Tag, "v")
	if _, ok := stableVersion(version); !ok || !prefixed || r.Draft || r.Prerelease {
		return checkedRelease{}, errors.New("GitHub did not return a stable Daymark release.")
	}
	name := "Daymark-Setup-" + version + "-x64.exe"
	expectedURL := releaseAssetBase + r.Tag + "/" + name
	var found checkedRelease
	for _, asset := range r.Assets {
		if asset.Name != name {
			continue
		}
		digest, marked := strings.CutPrefix(asset.Digest, "sha256:")
		hash, err := hex.DecodeString(digest)
		if found.version != "" || asset.State != "uploaded" || asset.URL != expectedURL || asset.Size <= 0 || asset.Size > maxSetupSize || !marked || err != nil || len(hash) != sha256.Size {
			return checkedRelease{}, errors.New("GitHub returned invalid verification details for the Daymark Windows installer.")
		}
		found = checkedRelease{version: version, url: expectedURL, size: asset.Size, sum: [sha256.Size]byte(hash)}
	}
	if found.version == "" {
		return checkedRelease{}, errors.New("This release has no Daymark Windows x64 installer yet.")
	}
	return found, nil
}

type updateStatus struct {
	CurrentVersion string `json:"currentVersion"`
	LatestVersion  string `json:"latestVersion,omitempty"`
	State          string `json:"state"`
}

func (r checkedRelease) status(currentVersion string) updateStatus {
	result := updateStatus{CurrentVersion: currentVersion, LatestVersion: r.version, State: "idle"}
	if r.version != "" {
		current, _ := stableVersion(currentVersion)
		latest, _ := stableVersion(r.version)
		result.State = "current"
		if slices.Compare(latest[:], current[:]) > 0 {
			result.State = "available"
		}
	}
	return result
}

type hostUpdater struct {
	// A check, download, or launch may run while other windows read local status.
	operation sync.Mutex
	started   bool
	cacheMu   sync.RWMutex
	latest    checkedRelease
	transport http.RoundTripper
	launch    func(string) error
}

func (u *hostUpdater) cached() checkedRelease {
	u.cacheMu.RLock()
	defer u.cacheMu.RUnlock()
	return u.latest
}

func (u *hostUpdater) cache(release checkedRelease) {
	u.cacheMu.Lock()
	defer u.cacheMu.Unlock()
	u.latest = release
}

func (h *financeHost) handleUpdates(w http.ResponseWriter, r *http.Request) {
	u := &h.updates
	if r.Method == "GET" {
		sendJSON(w, 200, u.cached().status(installedVersion))
		return
	}
	if !u.operation.TryLock() {
		hostError(w, 409, "An update check or download is already in progress.")
		return
	}
	defer u.operation.Unlock()
	if u.started {
		hostError(w, 409, "The Daymark installer is already opening.")
		return
	}
	if r.URL.Path == "/api/updates/check" {
		release, err := u.check(r.Context())
		u.cache(release)
		if err != nil {
			hostError(w, 502, err.Error())
			return
		}
		sendJSON(w, 200, release.status(installedVersion))
		return
	}
	var in struct {
		Version string `json:"version"`
	}
	if !readHostJSON(w, r, &in) {
		return
	}
	release := u.cached()
	if in.Version != release.version || release.status(installedVersion).State != "available" {
		hostError(w, 409, "Check for updates and select the available version before installing.")
		return
	}
	if err := u.install(r.Context(), h.dataDir, release); err != nil {
		hostError(w, 502, err.Error())
		return
	}
	u.started = true
	sendJSON(w, 200, map[string]bool{"started": true})
	_ = http.NewResponseController(w).Flush()
	if h.quit != nil {
		h.quit()
	}
}

func (u *hostUpdater) get(ctx context.Context, rawURL string, metadata bool) (*http.Response, error) {
	client := http.Client{Transport: u.transport, CheckRedirect: func(req *http.Request, via []*http.Request) error {
		// The metadata endpoint never needs a redirect. GitHub signs short-lived
		// download URLs on its release CDN, so allow query strings there only.
		target := req.URL
		if !metadata && len(via) <= 3 && target.Scheme == "https" && target.User == nil && target.Fragment == "" &&
			(target.Host == "release-assets.githubusercontent.com" || target.Host == "objects.githubusercontent.com") {
			req.Header.Del("Referer")
			return nil
		}
		return errors.New("unexpected GitHub redirect")
	}}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, rawURL, nil)
	if err != nil {
		return nil, errors.New("The Daymark release address is invalid.")
	}
	req.Header.Set("User-Agent", "Daymark/"+installedVersion)
	if metadata {
		req.Header.Set("Accept", "application/vnd.github+json")
		req.Header.Set("X-GitHub-Api-Version", "2022-11-28")
	} else {
		req.Header.Set("Accept", "application/octet-stream")
		req.Header.Set("Accept-Encoding", "identity")
	}
	resp, err := client.Do(req)
	if err != nil {
		return nil, errors.New("Daymark could not reach the official GitHub release. Check your connection and try again.")
	}
	if resp.StatusCode != http.StatusOK {
		resp.Body.Close()
		if resp.StatusCode == 429 || resp.StatusCode == 403 {
			return nil, errors.New("GitHub temporarily blocked the update request. Try again later.")
		}
		return nil, fmt.Errorf("GitHub could not provide the Daymark release (HTTP %d).", resp.StatusCode)
	}
	return resp, nil
}

func (u *hostUpdater) check(ctx context.Context) (checkedRelease, error) {
	ctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	resp, err := u.get(ctx, latestReleaseURL, true)
	if err != nil {
		return checkedRelease{}, err
	}
	defer resp.Body.Close()
	const limit = 1 << 20
	raw, err := io.ReadAll(io.LimitReader(resp.Body, limit+1))
	var result githubRelease
	if err != nil || len(raw) > limit || json.Unmarshal(raw, &result) != nil {
		return checkedRelease{}, errors.New("GitHub returned unreadable release details. Try checking again.")
	}
	return validateRelease(result)
}

func (u *hostUpdater) install(ctx context.Context, profile string, release checkedRelease) error {
	ctx, cancel := context.WithTimeout(ctx, 3*time.Minute)
	defer cancel()
	resp, err := u.get(ctx, release.url, false)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.ContentLength >= 0 && resp.ContentLength != release.size {
		return errors.New("The installer size differs from the GitHub release. Check for updates and try again.")
	}
	dir, err := filepath.Abs(filepath.Join(profile, "update-downloads"))
	if err != nil || profile == "" || os.MkdirAll(dir, 0700) != nil {
		return errors.New("Daymark could not create its update download folder.")
	}
	info, err := os.Lstat(dir)
	if err != nil || !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
		return errors.New("Daymark could not use its private update download folder.")
	}
	// The host owns the profile lock. A fixed partial name also bounds disk
	// use after an interrupted download or power loss.
	partial := filepath.Join(dir, "Daymark-Setup.partial")
	destination := filepath.Join(dir, "Daymark-Setup-x64.exe")
	if info, err := os.Lstat(partial); err == nil {
		if !info.Mode().IsRegular() || os.Remove(partial) != nil {
			return errors.New("Daymark could not clear its interrupted update download.")
		}
	} else if !os.IsNotExist(err) {
		return errors.New("Daymark could not clear its interrupted update download.")
	}
	f, err := os.OpenFile(partial, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return errors.New("Daymark could not save the update. Check available disk space and try again.")
	}
	defer os.Remove(partial)
	sum := sha256.New()
	n, copyErr := io.Copy(io.MultiWriter(f, sum), io.LimitReader(resp.Body, release.size+1))
	closeErr := f.Close()
	if copyErr != nil || closeErr != nil {
		return errors.New("The installer download was interrupted. Try installing again.")
	}
	if n != release.size || !bytes.Equal(sum.Sum(nil), release.sum[:]) {
		return errors.New("The downloaded installer failed its GitHub size or SHA-256 verification. Check for updates and try again.")
	}
	if ctx.Err() != nil {
		return errors.New("The update request ended before the installer could open.")
	}
	if err := markReleaseDownload(partial, release.url); err != nil {
		return errors.New("Windows could not mark the installer as an Internet download. Use the installer on the official GitHub release.")
	}
	if err := replacePrivateFile(partial, destination); err != nil {
		return errors.New("Daymark could not stage the verified installer. Close any open Daymark setup and try again.")
	}
	launch := u.launch
	if launch == nil {
		launch = openVerifiedSetup
	}
	if err := launch(destination); err != nil {
		return errors.New("The verified installer did not open. Check Windows security prompts and try again.")
	}
	return nil
}
