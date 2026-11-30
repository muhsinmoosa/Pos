// Package testdb gives integration tests exclusive use of the test database.
package testdb

import (
	"context"
	"os"
	"testing"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/muhsinmoosa/pos/api/internal/db"
)

const lockKey = 5_310_001 // arbitrary, shared by all test packages

// Open connects to TEST_POSTGRES_URL (skipping the test if unset), runs the core and the given modules' migrations, holds an advisory lock
// until the test ends (go test runs packages in parallel) and truncates all tables before and after.
func Open(t *testing.T, modules ...db.Migrations) *pgxpool.Pool {
	t.Helper()
	url := os.Getenv("TEST_POSTGRES_URL")
	if url == "" {
		t.Skip("TEST_POSTGRES_URL not set")
	}
	ctx := context.Background()
	pool, err := db.Open(ctx, url, modules...)
	if err != nil {
		t.Fatal(err)
	}
	conn, err := pool.Acquire(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := conn.Exec(ctx, `SELECT pg_advisory_lock($1)`, lockKey); err != nil {
		t.Fatal(err)
	}
	truncate := func() {
		if _, err := pool.Exec(ctx, `TRUNCATE users, businesses, fga_outbox RESTART IDENTITY CASCADE`); err != nil {
			t.Errorf("truncate: %v", err)
		}
	}
	truncate()
	t.Cleanup(func() {
		truncate()
		_, _ = conn.Exec(ctx, `SELECT pg_advisory_unlock($1)`, lockKey)
		conn.Release()
		pool.Close()
	})
	return pool
}
