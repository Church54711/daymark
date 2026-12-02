package main

import (
	"net"
	"slices"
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

func privateInterfaces() []net.IPNet {
	var nets []net.IPNet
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
			nets = append(nets, *n)
		}
	}
	return nets
}
func syncBindIPs(bind string, nets []net.IPNet) []string {
	requested := net.ParseIP(bind)
	if requested.To4() == nil {
		return nil
	}
	if requested.IsLoopback() {
		return []string{requested.String()}
	}
	var ips []string
	for _, n := range nets {
		if usableSyncNetwork(n) && (requested.IsUnspecified() || n.IP.Equal(requested)) && !slices.Contains(ips, n.IP.String()) {
			ips = append(ips, n.IP.String())
		}
	}
	return ips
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
	return samePrivateSubnet(local, peer, privateInterfaces())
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
