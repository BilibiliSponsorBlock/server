package main

import (
	"net"
	"testing"
)

func TestListenHTTP(t *testing.T) {
	for _, host := range []string{"127.0.0.1", "::1"} {
		t.Run(host, func(t *testing.T) {
			ln, err := listenHTTP(host, "0")
			if err != nil {
				if host == "::1" {
					if probe, probeErr := net.Listen("tcp6", "[::1]:0"); probeErr != nil {
						t.Skipf("IPv6 loopback unavailable: %v", probeErr)
					} else {
						probe.Close()
					}
				}
				t.Fatal(err)
			}
			defer ln.Close()
			if got := ln.Addr().(*net.TCPAddr).IP.String(); got != host {
				t.Fatalf("listening on %s, want %s", got, host)
			}
		})
	}
}
