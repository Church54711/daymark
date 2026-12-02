package main

import (
	"bufio"
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"time"
)

var errAgentIdentity = errors.New("Could not verify this ledger's agent grant. Open Daymark and reconnect the agent in Connections.")

func agentProof(token, host, nonce string) []byte {
	mac := hmac.New(sha256.New, []byte(token))
	io.WriteString(mac, "daymark-agent-v1\n"+host+"\n"+nonce)
	return mac.Sum(nil)
}

// This desktop-only challenge confirms that the server holds the same grant
// as the connector. The response cannot be reused for another port or nonce.
func (h *financeHost) agentProof(w http.ResponseWriter, r *http.Request) {
	nonce := r.Header.Get("X-Daymark-Challenge")
	raw, err := hex.DecodeString(nonce)
	if err != nil || len(raw) != 32 {
		hostError(w, 400, "Invalid agent challenge.")
		return
	}
	h.store.mu.Lock()
	token := h.store.data.AgentToken
	h.store.mu.Unlock()
	if token == "" {
		hostError(w, 403, "Enable agent access in Connections.")
		return
	}
	w.Header().Set("X-Daymark-Proof", hex.EncodeToString(agentProof(token, r.Host, nonce)))
	w.WriteHeader(http.StatusNoContent)
}

func activeAgentOrigin(dir string) (string, error) {
	b, err := os.ReadFile(filepath.Join(dir, "runtime.json"))
	if err != nil {
		return "", errors.New("Open Daymark on Windows to connect to the ledger.")
	}
	var meta struct {
		Origin string `json:"origin"`
	}
	if json.Unmarshal(b, &meta) != nil || !validAgentOrigin(meta.Origin) {
		return "", errAgentIdentity
	}
	return meta.Origin, nil
}

// Validate the destination on the same TCP connection that carries the
// bearer and private request body. A stale runtime file or a reused port
// cannot redirect those to another local process.
func verifiedAgentConn(ctx context.Context, origin, token string) (net.Conn, error) {
	u, err := url.Parse(origin)
	if err != nil {
		return nil, errAgentIdentity
	}
	var dialer net.Dialer
	conn, err := dialer.DialContext(ctx, "tcp", u.Host)
	if err != nil {
		return nil, err
	}
	ok := false
	defer func() {
		if !ok {
			conn.Close()
		}
	}()
	deadline := time.Now().Add(4 * time.Second)
	if d, has := ctx.Deadline(); has && d.Before(deadline) {
		deadline = d
	}
	if err := conn.SetDeadline(deadline); err != nil {
		return nil, err
	}
	var random [32]byte
	if _, err := rand.Read(random[:]); err != nil {
		return nil, err
	}
	nonce := hex.EncodeToString(random[:])
	req, err := http.NewRequestWithContext(ctx, "GET", origin+"/api/agent/proof", nil)
	if err != nil {
		return nil, errAgentIdentity
	}
	req.Header.Set("X-Daymark-Challenge", nonce)
	if err = req.Write(conn); err != nil {
		return nil, err
	}
	resp, err := http.ReadResponse(bufio.NewReader(io.LimitReader(conn, 8192)), req)
	if err != nil {
		return nil, errAgentIdentity
	}
	if resp.StatusCode != http.StatusNoContent || resp.Close {
		return nil, errAgentIdentity
	}
	received, err := hex.DecodeString(resp.Header.Get("X-Daymark-Proof"))
	if err != nil || !hmac.Equal(received, agentProof(token, u.Host, nonce)) {
		return nil, errAgentIdentity
	}
	if err = conn.SetDeadline(time.Time{}); err != nil {
		return nil, err
	}
	ok = true
	return conn, nil
}
