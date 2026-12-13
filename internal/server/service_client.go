package server

import (
	"crypto/tls"
	"errors"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
)

// Only the operator's configured HTTPS origin is trusted. The HTTP exception
// is for a local service at a literal loopback address.
func validServiceURL(addr string) bool {
	u, err := url.Parse(addr)
	if err != nil || u.Hostname() == "" || u.User != nil || u.RawQuery != "" || u.ForceQuery || strings.Contains(addr, "#") || strings.HasSuffix(u.Host, ":") || strings.ContainsAny(u.Path, "\\\r\n") {
		return false
	}
	if u.Scheme != "https" && !(u.Scheme == "http" && u.Hostname() == "127.0.0.1") {
		return false
	}
	if u.Port() != "" {
		port, err := strconv.ParseUint(u.Port(), 10, 16)
		if err != nil || port == 0 {
			return false
		}
	}
	for _, part := range strings.Split(u.Path, "/") {
		if part == ".." || part == "." {
			return false
		}
	}
	return true
}

// The file is the trust boundary. Environment overrides may supply credentials
// or turn off a service, but cannot enable or redirect a remote integration.
func (c Config) checkServiceDestinations(file Config) error {
	if c.UserCounterURL != "" && c.UserCounterURL != file.UserCounterURL {
		return errors.New("set the trusted userCounterURL in the JSON config")
	}
	dst, allowed := c.DumpDatabase.S3Upload, file.DumpDatabase.S3Upload
	if dst.Enabled && (!allowed.Enabled || dst.Endpoint != allowed.Endpoint || dst.Bucket != allowed.Bucket || dst.Path != allowed.Path) {
		return errors.New("enable S3 and set its trusted endpoint, bucket and path in the JSON config")
	}
	return nil
}

func serviceClient(addr string) (*http.Client, error) {
	if !validServiceURL(addr) {
		return nil, errors.New("service requires a configured HTTPS URL or local 127.0.0.1 endpoint")
	}
	u, _ := url.Parse(addr)
	transport := &http.Transport{
		DialContext:         (&net.Dialer{Timeout: 5 * time.Second}).DialContext,
		TLSClientConfig:     &tls.Config{MinVersion: tls.VersionTLS12},
		TLSHandshakeTimeout: 10 * time.Second, ResponseHeaderTimeout: 30 * time.Second, IdleConnTimeout: time.Minute,
	}
	return &http.Client{Transport: &originTransport{u.Scheme, u.Host, transport}, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}, nil
}

type originTransport struct {
	scheme, host string
	*http.Transport
}

func (t *originTransport) RoundTrip(r *http.Request) (*http.Response, error) {
	if r.URL.Scheme != t.scheme || r.URL.Host != t.host || r.URL.User != nil || r.Host != "" && r.Host != t.host {
		return nil, errors.New("request outside configured service origin")
	}
	return t.Transport.RoundTrip(r)
}
