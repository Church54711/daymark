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

// Opt-in sync binds each eligible address independently. The monitor reads the
// OS interface table without sending discovery traffic or opening a wildcard.
type deviceListener struct {
	mu        sync.Mutex
	store     *ledgerStore
	bind      string
	port      int
	handler   http.Handler
	cert      tls.Certificate
	active    map[string]*http.Server
	origins   []pairAddress
	boundPort int
	lastErr   string
	stopWatch chan struct{}
	// Injected by tests to simulate adapter and DHCP transitions on loopback.
	interfaces func() []syncAdapter
	listen     func(string, string) (net.Listener, error)
	pollEvery  time.Duration
}
type pairAddress struct {
	URL  string `json:"url"`
	Name string `json:"name"`
	IP   string `json:"-"`
}
type deviceDiscovery struct {
	HostLabel string   `json:"hostLabel"`
	Addresses []string `json:"addresses"`
}

func newHostHTTP(handler http.Handler) *http.Server {
	return &http.Server{Handler: handler, ReadHeaderTimeout: 10 * time.Second, ReadTimeout: 45 * time.Second, IdleTimeout: 90 * time.Second, MaxHeaderBytes: 32 << 10}
}
func (s *deviceListener) addresses() ([]pairAddress, int) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return slices.Clone(s.origins), s.boundPort
}
func discoveryFor(addrs []pairAddress) deviceDiscovery {
	ips := make([]string, 0, len(addrs))
	for _, a := range addrs {
		ips = append(ips, a.IP)
	}
	return deviceDiscovery{machineLocalName(), ips}
}
func (s *deviceListener) discovery() deviceDiscovery {
	origins, _ := s.addresses()
	return discoveryFor(origins)
}
func (s *deviceListener) status() map[string]any {
	s.mu.Lock()
	defer s.mu.Unlock()
	return map[string]any{"enabled": s.stopWatch != nil, "running": len(s.active) > 0, "error": s.lastErr}
}
func (s *deviceListener) set(enabled bool) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.store.mu.Lock()
	d := s.store.data
	var err error
	if d.SyncEnabled != enabled {
		d.SyncEnabled = enabled
		err = s.store.save(d)
	}
	s.store.mu.Unlock()
	if err != nil {
		return errors.New("Could not save the phone sync preference.")
	}
	if !enabled {
		s.closeLocked()
		return nil
	}
	if s.stopWatch == nil {
		s.stopWatch = make(chan struct{})
		s.active = make(map[string]*http.Server)
		s.boundPort = s.port
		go s.watch(s.stopWatch)
	}
	s.refreshLocked()
	return nil
}
func (s *deviceListener) watch(stop chan struct{}) {
	period := s.pollEvery
	if period <= 0 {
		period = 5 * time.Second
	}
	t := time.NewTicker(period)
	defer t.Stop()
	for {
		select {
		case <-stop:
			return
		case <-t.C:
			s.mu.Lock()
			if s.stopWatch == stop {
				s.refreshLocked()
			}
			s.mu.Unlock()
		}
	}
}

// Keep each surviving connection alive while removing departed interfaces and
// attempting the new ones. A temporary failure is retried on the next refresh.
func (s *deviceListener) refreshLocked() {
	var candidates []syncAdapter
	if ip := net.ParseIP(s.bind); ip.To4() != nil && ip.IsLoopback() {
		candidates = []syncAdapter{{Name: "Loopback", Network: net.IPNet{IP: ip, Mask: net.CIDRMask(8, 32)}}}
	} else {
		get := s.interfaces
		if get == nil {
			get = privateAdapters
		}
		candidates = eligibleAdapters(s.bind, get())
	}
	wanted := make(map[string]bool, len(candidates))
	for _, a := range candidates {
		wanted[a.Network.IP.String()] = true
	}
	for ip, server := range s.active {
		if !wanted[ip] {
			delete(s.active, ip)
			_ = server.Close()
		}
	}
	s.origins = nil
	listen := s.listen
	if listen == nil {
		listen = net.Listen
	}
	for _, a := range candidates {
		ip := a.Network.IP.String()
		if s.active[ip] == nil {
			ln, err := listen("tcp4", net.JoinHostPort(ip, strconv.Itoa(s.boundPort)))
			if err != nil {
				continue
			}
			if s.boundPort == 0 {
				s.boundPort = ln.Addr().(*net.TCPAddr).Port
			}
			server := newHostHTTP(s.handler)
			s.active[ip] = server
			cfg := &tls.Config{Certificates: []tls.Certificate{s.cert}, MinVersion: tls.VersionTLS12}
			go s.serve(ip, server, tls.NewListener(privatePeerListener{ln}, cfg))
		}
		s.origins = append(s.origins, pairAddress{"https://" + net.JoinHostPort(ip, strconv.Itoa(s.boundPort)), a.Name, ip})
	}
	s.lastErr = ""
	if len(s.origins) == 0 {
		if len(candidates) == 0 {
			s.lastErr = "Waiting for a private IPv4 network. Phone sync will reconnect automatically."
		} else {
			s.lastErr = "Waiting for the phone sync port. Close the other program using it and Daymark will retry."
		}
	}
}
func (s *deviceListener) serve(ip string, server *http.Server, ln net.Listener) {
	_ = server.Serve(ln)
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.active[ip] == server {
		delete(s.active, ip)
		s.origins = slices.DeleteFunc(s.origins, func(a pairAddress) bool { return a.IP == ip })
		if len(s.active) == 0 {
			s.lastErr = "Waiting for the network. Phone sync will reconnect automatically."
		}
	}
}
func (s *deviceListener) closeLocked() {
	if s.stopWatch != nil {
		close(s.stopWatch)
		s.stopWatch = nil
	}
	for _, server := range s.active {
		_ = server.Close()
	}
	s.active = nil
	s.origins = nil
	s.boundPort = 0
	s.lastErr = ""
}
func (s *deviceListener) close() { s.mu.Lock(); defer s.mu.Unlock(); s.closeLocked() }
