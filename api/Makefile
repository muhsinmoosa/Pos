.PHONY: run test vet fmt build e2e

# Start the stack first: docker compose -f ../deploy/docker-compose.yml up -d
run:
	go run ./cmd/api

# Integration tests need a Postgres database; compose creates pos_test.
TEST_POSTGRES_URL ?= postgres://pos:pos_dev_password@localhost:5432/pos_test?sslmode=disable
test:
	TEST_POSTGRES_URL="$(TEST_POSTGRES_URL)" go test ./...

vet:
	go vet ./...

fmt:
	gofmt -w .

build:
	go build -o bin/api ./cmd/api

# Against the running stack + API: Kratos -> Hydra PKCE -> API -> OpenFGA.
e2e:
	python3 ../deploy/scripts/e2e.py
