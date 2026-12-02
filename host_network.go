package main

import (
	"net"
	"os"
	"sort"
	"strings"
)

func privateSyncIP(ip net.IP) bool {
	v := ip.To4()
	return v != nil && (v.IsPrivate() || (v[0] == 100 && v[1] >= 64 && v[1] <= 127))
}

func usableSyncNetwork(n net.IPNet) bool {
	ip := n.IP.To4()
	if !privateSyncIP(ip) {
		return false
	}
	ones, bits := n.Mask.Size()
	// Never let a broad interface mask extend admission beyond the address
	// block intended for the interface. A /32 has no directly connected peer.
	minPrefix := 8
	switch ip[0] {
	case 100:
		minPrefix = 10
	case 172:
		minPrefix = 12
	case 192:
		minPrefix = 16
	}
	return bits == 32 && ones >= minPrefix && ones < 32
}

type syncAdapter struct {
	Name         string
	Network      net.IPNet
	PointToPoint bool
}

func privateAdapters() []syncAdapter {
	var adapters []syncAdapter
	ifaces, _ := net.Interfaces()
	for _, iface := range ifaces {
		if iface.Flags&net.FlagUp == 0 || iface.Flags&net.FlagLoopback != 0 {
			continue
		}
		addrs, _ := iface.Addrs()
		for _, a := range addrs {
			n, ok := a.(*net.IPNet)
			if !ok || !privateSyncIP(n.IP) {
				continue
			}
			if !usableSyncNetwork(*n) {
				continue
			}
			adapters = append(adapters, syncAdapter{iface.Name, *n, iface.Flags&net.FlagPointToPoint != 0})
		}
	}
	return adapters
}
func linkRank(a syncAdapter) int {
	name := strings.ToLower(a.Name)
	if a.Network.IP.To4()[0] == 100 {
		return 4
	}
	if a.PointToPoint {
		return 3
	}
	for _, part := range []string{"vpn", "virtual", "vethernet", "tailscale", "zerotier", "wireguard", "vmware", "hyper-v", "wsl", "tap-", "tun", "docker", "loopback", "bluetooth", "wifi direct", "wi-fi direct", "host-only"} {
		if strings.Contains(name, part) {
			return 3
		}
	}
	if strings.Contains(name, "wi-fi") || strings.Contains(name, "wifi") || strings.Contains(name, "wireless") || strings.HasPrefix(name, "wlan") {
		return 0
	}
	if strings.Contains(name, "ethernet") || strings.HasPrefix(name, "eth") {
		return 1
	}
	return 2
}
func eligibleAdapters(bind string, adapters []syncAdapter) []syncAdapter {
	requested := net.ParseIP(bind)
	if requested.To4() == nil {
		return nil
	}
	var eligible []syncAdapter
	for _, a := range adapters {
		if usableSyncNetwork(a.Network) && (requested.IsUnspecified() || a.Network.IP.Equal(requested)) {
			eligible = append(eligible, a)
		}
	}
	sort.SliceStable(eligible, func(i, j int) bool { return linkRank(eligible[i]) < linkRank(eligible[j]) })
	seen := map[string]bool{}
	result := eligible[:0]
	for _, a := range eligible {
		ip := a.Network.IP.String()
		if !seen[ip] {
			result = append(result, a)
			seen[ip] = true
		}
	}
	return result
}
func machineLocalName() string {
	hostname, _ := os.Hostname()
	label, _, _ := strings.Cut(strings.ToLower(strings.TrimSpace(hostname)), ".")
	if len(label) == 0 || len(label) > 63 || label[0] == '-' || label[len(label)-1] == '-' || label == "localhost" {
		return ""
	}
	for _, r := range label {
		if !(r >= 'a' && r <= 'z' || r >= '0' && r <= '9' || r == '-') {
			return ""
		}
	}
	return label + ".local"
}
func samePrivateSubnet(local, peer net.IP, nets []net.IPNet) bool {
	if local.To4() == nil || peer.To4() == nil {
		return false
	}
	if local.IsLoopback() || peer.IsLoopback() {
		return local.IsLoopback() && peer.IsLoopback()
	}
	if !privateSyncIP(local) || !privateSyncIP(peer) {
		return false
	}
	for _, n := range nets {
		if usableSyncNetwork(n) && n.IP.Equal(local) && n.Contains(peer) {
			return true
		}
	}
	return false
}
func currentSyncPeer(local, peer net.IP) bool {
	if local.To4() != nil && local.IsLoopback() {
		return peer.To4() != nil && peer.IsLoopback()
	}
	adapters := privateAdapters()
	nets := make([]net.IPNet, 0, len(adapters))
	for _, a := range adapters {
		nets = append(nets, a.Network)
	}
	return samePrivateSubnet(local, peer, nets)
}

// Drop off-subnet connections before TLS, including requests received through
// a router forwarding the port from a public source. Re-read the actual subnet
// to honor interface changes while the process is running.
type privatePeerListener struct{ net.Listener }

func (ln privatePeerListener) Accept() (net.Conn, error) {
	for {
		c, err := ln.Listener.Accept()
		if err != nil {
			return nil, err
		}
		local, lok := c.LocalAddr().(*net.TCPAddr)
		peer, pok := c.RemoteAddr().(*net.TCPAddr)
		if lok && pok && currentSyncPeer(local.IP, peer.IP) {
			return c, nil
		}
		c.Close()
	}
}
