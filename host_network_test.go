package main

import (
	"context"
	"crypto/tls"
	"net"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strconv"
	"sync"
	"testing"
	"time"
)

type simulatedSocket struct {
	ip   net.IP
	stop chan struct{}
	once sync.Once
}

func (l *simulatedSocket) Accept() (net.Conn, error) { <-l.stop; return nil, net.ErrClosed }
func (l *simulatedSocket) Close() error              { l.once.Do(func() { close(l.stop) }); return nil }
func (l *simulatedSocket) Addr() net.Addr            { return &net.TCPAddr{IP: l.ip, Port: 47832} }

func TestNetworkChangesRebindAndPreservePairs(t *testing.T) {
	f := testHost(t)
	var mu sync.Mutex
	var adapters []syncAdapter
	var tried []string
	toAdapter := func(name, ip string) syncAdapter {
		return syncAdapter{Name: name, Network: net.IPNet{IP: net.ParseIP(ip).To4(), Mask: net.CIDRMask(24, 32)}}
	}
	l := f.h.syncService
	l.bind = "0.0.0.0"
	l.port = 47832
	l.pollEvery = 5 * time.Millisecond
	l.interfaces = func() []syncAdapter { mu.Lock(); defer mu.Unlock(); return append([]syncAdapter{}, adapters...) }
	l.listen = func(network, addr string) (net.Listener, error) {
		host, port, err := net.SplitHostPort(addr)
		if network != "tcp4" || err != nil || port != strconv.Itoa(l.port) || !privateSyncIP(net.ParseIP(host)) {
			t.Errorf("unsafe attempted bind %s", addr)
			return nil, net.ErrClosed
		}
		mu.Lock()
		tried = append(tried, host)
		mu.Unlock()
		return &simulatedSocket{ip: net.ParseIP(host), stop: make(chan struct{})}, nil
	}
	originalID := f.h.store.data.HostID
	beforePin := f.h.fingerprint
	set := func(list ...syncAdapter) { mu.Lock(); adapters = list; mu.Unlock() }
	waitFor := func(expected ...string) {
		t.Helper()
		deadline := time.Now().Add(2 * time.Second)
		for {
			addrs, _ := l.addresses()
			var urls []string
			for _, a := range addrs {
				urls = append(urls, a.IP)
			}
			if reflect.DeepEqual(urls, expected) {
				return
			}
			if time.Now().After(deadline) {
				t.Fatalf("wanted %v; last observed %v", expected, urls)
			}
			time.Sleep(5 * time.Millisecond)
		}
	}
	if err := l.set(true); err != nil {
		t.Fatal(err)
	}
	if st := l.status(); st["enabled"] != true || st["running"] != false {
		t.Fatalf("missing network discarded explicit preference: %v", st)
	}
	hotspot := toAdapter("Wi-Fi", "192.168.5.42")
	vpn := toAdapter("Ethernet VPN", "10.10.1.2")
	carrier := toAdapter("CGNAT", "100.64.1.2")
	public := toAdapter("Ethernet 3", "203.0.113.3")
	set(vpn, carrier, public, hotspot)
	waitFor("192.168.5.42", "10.10.1.2", "100.64.1.2")
	addrs, _ := l.addresses()
	if addrs[0].Name != "Wi-Fi" {
		t.Fatal("physical Wi-Fi should be first")
	}
	set(toAdapter("Wi-Fi", "192.168.5.79"), public)
	waitFor("192.168.5.79")
	set(public)
	waitFor()
	set(hotspot)
	waitFor("192.168.5.42")
	if err := l.set(false); err != nil {
		t.Fatal(err)
	}
	set(carrier)
	time.Sleep(20 * time.Millisecond)
	waitFor()
	mu.Lock()
	defer mu.Unlock()
	for _, ip := range tried {
		if ip == "203.0.113.3" || ip == "0.0.0.0" {
			t.Fatal("public or wildcard attempt", ip)
		}
	}
	_, pin, err := hostCertificate(f.h.dataDir)
	if err != nil || pin != beforePin || f.h.store.data.HostID != originalID {
		t.Fatal("interface changes replaced private host identity")
	}
}

func TestSyncNetworkBoundary(t *testing.T) {
	netOf := func(ip string, prefix int) net.IPNet {
		return net.IPNet{IP: net.ParseIP(ip).To4(), Mask: net.CIDRMask(prefix, 32)}
	}
	nets := []net.IPNet{netOf("192.168.3.7", 24), netOf("100.64.4.12", 24), netOf("203.0.113.15", 24), netOf("10.1.1.7", 32), netOf("172.16.1.2", 4)}
	for _, c := range []struct {
		local, remote string
		ok            bool
	}{
		{"192.168.3.7", "192.168.3.19", true},
		{"192.168.3.7", "192.168.4.19", false},
		{"192.168.3.7", "10.0.0.15", false},
		{"192.168.3.7", "203.0.113.8", false},
		{"192.168.3.7", "127.0.0.1", false},
		{"203.0.113.15", "192.168.3.5", false},
		{"203.0.113.15", "203.0.113.9", false},
		{"100.64.4.12", "100.64.4.3", true},
		{"100.64.4.12", "100.64.5.3", false},
		{"192.168.3.200", "192.168.3.19", false},
		{"10.1.1.7", "10.1.1.2", false},
		{"172.16.1.2", "192.168.3.19", false},
		{"127.0.0.1", "127.0.0.1", true},
		{"127.0.0.1", "192.168.3.19", false},
		{"::1", "::1", false},
	} {
		if got := samePrivateSubnet(net.ParseIP(c.local), net.ParseIP(c.remote), nets); got != c.ok {
			t.Errorf("%s from %s: got %v", c.local, c.remote, got)
		}
	}
	want := []string{"192.168.3.7", "100.64.4.12"}
	var adapters []syncAdapter
	for _, n := range nets {
		adapters = append(adapters, syncAdapter{Name: "Ethernet", Network: n})
	}
	var got []string
	for _, a := range eligibleAdapters("0.0.0.0", adapters) {
		got = append(got, a.Network.IP.String())
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("unsafe bind or excluded LAN: %v", got)
	}
	for _, ip := range []string{"203.0.113.15", "10.1.1.7", "172.16.1.2", "::", "192.168.3.200"} {
		if len(eligibleAdapters(ip, adapters)) != 0 {
			t.Errorf("admitted invalid bind %s", ip)
		}
	}
}

func TestMobileHandlerRejectsPublicOrForwardedRequests(t *testing.T) {
	f := testHost(t)
	for _, c := range []struct{ dest, source, host string }{
		{"127.0.0.1", "203.0.113.8", "127.0.0.1"},
		{"203.0.113.5", "192.168.3.10", "203.0.113.5"},
		{"127.0.0.1", "127.0.0.1", "other.invalid"},
	} {
		r := httptest.NewRequest("GET", "https://"+c.host+":47832/api/state", nil)
		r.RemoteAddr = net.JoinHostPort(c.source, "54021")
		r = r.WithContext(context.WithValue(r.Context(), http.LocalAddrContextKey, &net.TCPAddr{IP: net.ParseIP(c.dest), Port: 47832}))
		r.TLS = &tls.ConnectionState{}
		rec := httptest.NewRecorder()
		f.h.handler(false).ServeHTTP(rec, r)
		if rec.Code != 403 {
			t.Fatalf("%v expected rejection before authentication, got %d", c, rec.Code)
		}
	}
}
