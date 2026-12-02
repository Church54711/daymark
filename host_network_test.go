package main

import (
	"context"
	"crypto/tls"
	"net"
	"net/http"
	"net/http/httptest"
	"reflect"
	"testing"
)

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
	if got := syncBindIPs("0.0.0.0", nets); !reflect.DeepEqual(got, want) {
		t.Fatalf("unsafe bind or excluded LAN: %v", got)
	}
	for _, ip := range []string{"203.0.113.15", "10.1.1.7", "172.16.1.2", "::", "192.168.3.200"} {
		if len(syncBindIPs(ip, nets)) != 0 {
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
