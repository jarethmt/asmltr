package main

import (
	"net"
	"regexp"
	"strings"

	"github.com/pion/ice/v4"
	"github.com/pion/webrtc/v4"
)

// ICE candidate hygiene.
//
// Without this the agent handed Pion every interface the machine had. On a real laptop that
// was seven IPv4 addresses: the Wi-Fi NIC, a WSL/Hyper-V bridge, a Pangolin mesh adapter and
// FOUR 169.254 link-local addresses from idle "Local Area Connection*" pseudo-adapters.
//
// Why that breaks a session rather than merely wasting effort:
//
//   - A 169.254 link-local address is only meaningful on its own segment. It can never be
//     reached by a phone, but ICE still enumerates a pair for it and still waits out the
//     retransmission schedule on it.
//   - The pair list is the cross product of both peers' candidates, checked in priority
//     order. Junk host candidates carry the SAME high priority as the real NIC (host
//     candidates outrank reflexive ones), so they are checked FIRST and the useful pair can
//     still be waiting when the 30s failure timer expires. The observed symptom was exactly
//     that: `connecting` for thirty seconds, then `failed`, with signaling perfectly healthy.
//   - mDNS is worse than useless here. Pion can replace a host candidate with an obfuscated
//     `<uuid>.local` name for privacy; a phone on another network cannot resolve it, so the
//     candidate is dead on arrival. It is disabled explicitly rather than left to the
//     library default, because the default has changed between versions.
//
// Deliberately NOT filtered: the mesh adapter. It is a legitimate path when both peers are
// on the mesh, and the design keeps media off the mesh only as a *requirement*, not a
// prohibition — if ICE finds the mesh is the best route, taking it is correct.
var defaultVirtualIface = regexp.MustCompile(`(?i)vethernet|hyper-v|wsl|virtualbox|vmware|loopback pseudo|npcap|teredo|isatap|6to4`)

// newSettingEngine builds the Pion SettingEngine the agent uses for every peer connection.
func newSettingEngine(cfg Config, logf func(string, ...interface{})) webrtc.SettingEngine {
	var se webrtc.SettingEngine

	// See the comment above: an unresolvable .local candidate is strictly worse than none.
	se.SetICEMulticastDNSMode(ice.MulticastDNSModeDisabled)

	denyIface := defaultVirtualIface
	if strings.TrimSpace(cfg.ICEInterfaceDeny) != "" {
		if re, err := regexp.Compile("(?i)" + cfg.ICEInterfaceDeny); err == nil {
			denyIface = re
		} else {
			logf("ice: ignoring unparsable ice_interface_deny %q: %v", cfg.ICEInterfaceDeny, err)
		}
	}

	se.SetInterfaceFilter(func(name string) bool {
		if denyIface.MatchString(name) {
			logf("ice: skipping interface %q (matches deny pattern)", name)
			return false
		}
		return true
	})

	se.SetIPFilter(func(ip net.IP) bool {
		if ip == nil || ip.IsLoopback() || ip.IsUnspecified() || ip.IsMulticast() {
			return false
		}
		// IPv4 169.254/16 and IPv6 fe80::/10. These are the four junk candidates that
		// starved the real pair; excludable via config only for a deliberate
		// same-segment setup where link-local is the ONLY path.
		if ip.IsLinkLocalUnicast() && !cfg.ICEAllowLinkLocal {
			logf("ice: skipping link-local address %s", ip)
			return false
		}
		return true
	})

	return se
}
