// Package db opens the Postgres pool and runs migrations.
package db

import (
	"context"
	"embed"
	"fmt"
	"io/fs"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/jackc/pgx/v5/stdlib"
	"github.com/pressly/goose/v3"
	"github.com/pressly/goose/v3/lock"
)

//go:embed migrations/*.sql
var migrations embed.FS

// Migrations is one module's migration set: Dir holds goose *.sql files; versions are kept in their own table,
// goose_db_version_<Name>, so modules number their files independently.
type Migrations struct {
	Name string
	Dir  fs.FS
}

// Open connects to Postgres and applies pending migrations: the core's first, then each module's in order.
func Open(ctx context.Context, url string, modules ...Migrations) (*pgxpool.Pool, error) {
	pool, err := pgxpool.New(ctx, url)
	if err != nil {
		return nil, fmt.Errorf("postgres: %w", err)
	}
	if err := pool.Ping(ctx); err != nil {
		pool.Close()
		return nil, fmt.Errorf("postgres ping: %w", err)
	}
	if err := Migrate(ctx, pool, modules...); err != nil {
		pool.Close()
		return nil, err
	}
	return pool, nil
}

// Migrate applies pending migrations: internal/db/migrations (core), then each module's. Add a new numbered file;
// never edit an applied one.
func Migrate(ctx context.Context, pool *pgxpool.Pool, modules ...Migrations) error {
	sqlDB := stdlib.OpenDBFromPool(pool)
	defer sqlDB.Close()
	core, err := fs.Sub(migrations, "migrations")
	if err != nil {
		return err
	}
	sets := append([]Migrations{{Name: "", Dir: core}}, modules...)
	for i, set := range sets {
		if set.Dir == nil {
			continue
		}
		// Session advisory lock (one per set): API instances and test packages starting together apply each
		// migration once.
		locker, err := lock.NewPostgresSessionLocker(lock.WithLockID(lockID + int64(i)))
		if err != nil {
			return fmt.Errorf("migrations: %w", err)
		}
		opts := []goose.ProviderOption{goose.WithSessionLocker(locker)}
		if set.Name != "" {
			opts = append(opts, goose.WithTableName("goose_db_version_"+set.Name))
		}
		provider, err := goose.NewProvider(goose.DialectPostgres, sqlDB, set.Dir, opts...)
		if err != nil {
			return fmt.Errorf("migrations %q: %w", set.Name, err)
		}
		if _, err := provider.Up(ctx); err != nil {
			return fmt.Errorf("migrate up %q: %w", set.Name, err)
		}
	}
	return nil
}

const lockID = 5_310_200
