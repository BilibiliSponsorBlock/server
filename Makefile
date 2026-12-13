GO ?= go
REVISION ?= $(shell git rev-parse HEAD 2>/dev/null || echo unknown)
GO_PACKAGES := ./cmd/... ./internal/...

.PHONY: build-go run-go check-go test-go web
build-go:
	$(GO) build -trimpath -ldflags="-X github.com/BilibiliSponsorBlock/server/internal/server.Commit=$(REVISION)" -o dist/bsb ./cmd/bsb
run-go: build-go
	./dist/bsb -config config.json
web:
	npm ci --prefix web
	npm run web:build
test-go:
	$(GO) test -race -count=1 $(GO_PACKAGES)
check-go: build-go
	@test "$$BSB_GO_TEST" = "1" || (echo 'Requires isolated local PostgreSQL and Redis. See doc/Go-Server.md.'; exit 1)
	$(GO) mod verify
	$(GO) vet $(GO_PACKAGES)
	BSB_GO_NODE=1 $(MAKE) test-go
	node scripts/test-go-http.cjs dist/bsb
