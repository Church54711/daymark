package main

import (
	"crypto/tls"
	"errors"
	"net"
	"net/http"
	"slices"
	"strconv"
	"sync"
	"time"
)

// No mobile socket is allocated until its owner enables sync. An unspecified
// bind selects eligible interface addresses individually, never a wildcard.
type deviceListener struct {
	mu        sync.Mutex
	store     *ledgerStore
	bind      string
	port      int
	handler   http.Handler
	cert      tls.Certificate
	server    *http.Server
	origins   []string
	boundPort int
	lastErr   string
}

func newHostHTTP(handler http.Handler) *http.Server {
	return &http.Server{Handler: handler, ReadHeaderTimeout: 10 * time.Second, ReadTimeout: 45 * time.Second, IdleTimeout: 90 * time.Second, MaxHeaderBytes: 32 << 10}
}
func (s *deviceListener) addresses() ([]string, int) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return slices.Clone(s.origins), s.boundPort
}
func (s *deviceListener) status() map[string]any {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.store.mu.Lock()
	enabled := s.store.data.SyncEnabled
	s.store.mu.Unlock()
	return map[string]any{"enabled": enabled, "running": s.server != nil, "error": s.lastErr}
}

func (s *deviceListener) openSockets() ([]net.Listener, error) {
	binds := syncBindIPs(s.bind, privateInterfaces())
	if len(binds) == 0 {
		return nil, errors.New("Connect this PC to a private IPv4 network before enabling phone sync.")
	}
	port := s.port
	var sockets []net.Listener
	for _, addr := range binds {
		ln, err := net.Listen("tcp4", net.JoinHostPort(addr, strconv.Itoa(port)))
		if err != nil {
			continue
		}
		sockets = append(sockets, ln)
		if port == 0 {
			port = ln.Addr().(*net.TCPAddr).Port
		}
	}
	if len(sockets) == 0 {
		return nil, errors.New("Phone sync could not open its port. Close the other program using it and try again.")
	}
	return sockets, nil
}
func (s *deviceListener) set(enabled bool) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	var sockets []net.Listener
	if enabled && s.server == nil {
		var err error
		if sockets, err = s.openSockets(); err != nil {
			s.lastErr = err.Error()
			return err
		}
	}
	s.store.mu.Lock()
	d := s.store.data
	var err error
	if d.SyncEnabled != enabled {
		d.SyncEnabled = enabled
		err = s.store.save(d)
	}
	s.store.mu.Unlock()
	if err != nil {
		for _, ln := range sockets {
			ln.Close()
		}
		return errors.New("Could not save the phone sync preference.")
	}
	s.lastErr = ""
	if !enabled {
		s.closeLocked()
		return nil
	}
	if len(sockets) > 0 {
		server := newHostHTTP(s.handler)
		s.server = server
		s.boundPort = sockets[0].Addr().(*net.TCPAddr).Port
		cfg := &tls.Config{Certificates: []tls.Certificate{s.cert}, MinVersion: tls.VersionTLS12}
		for _, ln := range sockets {
			s.origins = append(s.origins, "https://"+ln.Addr().String())
			go s.serve(server, tls.NewListener(privatePeerListener{ln}, cfg))
		}
	}
	return nil
}
func (s *deviceListener) serve(server *http.Server, ln net.Listener) {
	err := server.Serve(ln)
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.server == server && !errors.Is(err, http.ErrServerClosed) {
		s.closeLocked()
		s.lastErr = "Phone sync stopped. Enable it again to reconnect."
	}
}
func (s *deviceListener) closeLocked() {
	if s.server != nil {
		_ = s.server.Close()
		s.server = nil
		s.origins = nil
		s.boundPort = 0
	}
}
func (s *deviceListener) close() { s.mu.Lock(); defer s.mu.Unlock(); s.closeLocked() }
