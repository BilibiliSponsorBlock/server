package main

import (
	"context"
	"flag"
	"fmt"
	"github.com/BilibiliSponsorBlock/server/internal/server"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"
)

func main() {
	path := flag.String("config", "", "JSON5 or JSON file (default: use config.json5 if present)")
	health := flag.Bool("healthcheck", false, "check local readiness")
	flag.Parse()
	if flag.NArg() == 1 && flag.Arg(0) == "admin-id" {
		raw, digest := server.NewAdminID()
		fmt.Printf("Login ID (keep secret): %s\nConfiguration hash: %s\n", raw, digest)
		return
	}
	if flag.NArg() > 0 && (flag.NArg() != 1 || flag.Arg(0) != "backup" || *health) {
		log.Fatal("usage: bsb [-config FILE] [-healthcheck | backup] | bsb admin-id")
	}
	c, e := server.Load(*path)
	if e != nil {
		log.Fatal(e)
	}
	if *health {
		client := http.Client{Timeout: 4 * time.Second}
		r, e := client.Get(fmt.Sprintf("http://127.0.0.1:%d/api/ready", c.Port))
		if e != nil || r.StatusCode != 200 {
			os.Exit(1)
		}
		r.Body.Close()
		return
	}
	if flag.Arg(0) == "backup" {
		if e := server.ManualBackup(c); e != nil {
			log.Fatal(e)
		}
		return
	}
	s, e := server.New(c)
	if e != nil {
		log.Fatal(e)
	}
	defer s.Close()
	if c.Mode == "init-db-and-exit" {
		return
	}
	ln, e := net.Listen("tcp", fmt.Sprintf(":%d", c.Port))
	if e != nil {
		log.Fatal(e)
	}
	httpd := http.Server{Handler: s, ReadHeaderTimeout: 10 * time.Second, ReadTimeout: 30 * time.Second, IdleTimeout: 65 * time.Second}
	sig, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	done := make(chan error, 1)
	go func() { done <- httpd.Serve(ln) }()
	log.Printf("BSB Go listening on %s", ln.Addr())
	select {
	case <-sig.Done():
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		if e = httpd.Shutdown(ctx); e != nil {
			log.Print(e)
		}
	case e = <-done:
		log.Print(e)
	}
}
