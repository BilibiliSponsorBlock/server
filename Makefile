GO ?= go
REVISION ?= $(shell git rev-parse HEAD 2>/dev/null || echo unknown)
export RELEASE_TAG
GO_PACKAGES := ./cmd/... ./internal/... ./test/...

.PHONY: build-go run-go check-go test-go web
build-go:
	$(GO) build -trimpath -ldflags="-X github.com/BilibiliSponsorBlock/server/internal/server.Commit=$(REVISION) -X github.com/BilibiliSponsorBlock/server/internal/server.ReleaseTag=$${RELEASE_TAG}" -o dist/bsb ./cmd/bsb
run-go: build-go
	./dist/bsb
web: export GIT_COMMIT = $(REVISION)
web:
	npm ci --prefix web
	npm --prefix web run build
test-go:
	$(GO) test -race -count=1 $(GO_PACKAGES)
check-go: build-go
	@test "$$BSB_GO_TEST" = "1" || (echo 'Requires isolated local PostgreSQL and Redis. See doc/Go-Server.md.'; exit 1)
	$(GO) mod verify
	$(GO) vet $(GO_PACKAGES)
	BSB_TEST_BINARY="$(abspath dist/bsb)" $(MAKE) test-go
