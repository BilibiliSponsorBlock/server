package server

import (
	"context"
	"errors"
	"io"
	"math/rand/v2"
	"net/http"
	"strings"
	"time"
)

func (s *Server) startUserCounter() error {
	if s.C.UserCounterURL == "" {
		return nil
	}
	if s.C.UserCounterRatio < 1 || s.C.GlobalSalt == "" {
		return errors.New("user counting requires globalSalt and a positive userCounterRatio")
	}
	client, err := serviceClient(s.C.UserCounterURL)
	if err != nil {
		return err
	}
	s.samples = make(chan string, 128)
	s.run(func() { defer client.CloseIdleConnections(); s.runUserCounter(client) })
	return nil
}
func (s *Server) sampleUser(ip string) {
	if s.samples == nil || ip == "" || rand.IntN(s.C.UserCounterRatio) != 0 {
		return
	}
	select {
	case s.samples <- sha(ip + s.C.GlobalSalt):
	default:
	}
}
func (s *Server) runUserCounter(client *http.Client) {
	endpoint := strings.TrimRight(s.C.UserCounterURL, "/") + "/api/v1/addIP?hashedIP="
	for {
		select {
		case <-s.ctx.Done():
			return
		case digest := <-s.samples:
			ctx, cancel := context.WithTimeout(s.ctx, 2*time.Second)
			req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint+digest, nil)
			if err == nil {
				if res, err := client.Do(req); err == nil {
					_, _ = io.Copy(io.Discard, io.LimitReader(res.Body, 4096))
					res.Body.Close()
				}
			}
			cancel()
		}
	}
}
