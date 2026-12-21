VERSION ?= $(shell git describe --tags --always --dirty 2>/dev/null || echo dev)
PKG := github.com/rannday/bbrs
VERSION_VAR := $(PKG)/internal/version.Version
LDFLAGS := -s -w -X $(VERSION_VAR)=$(VERSION)

.PHONY: build install test fmt vet tidy clean release

build:
	go build -ldflags "$(LDFLAGS)" -o bbrs ./cmd/bbrs

install:
	go install -ldflags "$(LDFLAGS)" ./cmd/bbrs

test:
	go test ./...

fmt:
	go fmt ./...

vet:
	go vet ./...

tidy:
	go mod tidy

release:
	mkdir -p tmp/release
	GOOS=linux GOARCH=amd64 CGO_ENABLED=0 go build -ldflags "$(LDFLAGS)" -o tmp/release/bbrs-linux-amd64 ./cmd/bbrs
	GOOS=linux GOARCH=arm64 CGO_ENABLED=0 go build -ldflags "$(LDFLAGS)" -o tmp/release/bbrs-linux-arm64 ./cmd/bbrs
	GOOS=windows GOARCH=amd64 CGO_ENABLED=0 go build -ldflags "$(LDFLAGS)" -o tmp/release/bbrs-windows-amd64.exe ./cmd/bbrs
	GOOS=windows GOARCH=arm64 CGO_ENABLED=0 go build -ldflags "$(LDFLAGS)" -o tmp/release/bbrs-windows-arm64.exe ./cmd/bbrs
	GOOS=darwin GOARCH=amd64 CGO_ENABLED=0 go build -ldflags "$(LDFLAGS)" -o tmp/release/bbrs-darwin-amd64 ./cmd/bbrs
	GOOS=darwin GOARCH=arm64 CGO_ENABLED=0 go build -ldflags "$(LDFLAGS)" -o tmp/release/bbrs-darwin-arm64 ./cmd/bbrs

clean:
	rm -f bbrs
	rm -rf tmp/release
