package config

import (
	"fmt"
	"os"
)

type Config struct {
	ListenAddr string
	PGHost     string
	PGPort     string
	PGUser     string
	PGPassword string
	PGDatabase string
}

func Load() (*Config, error) {
	host := first(os.Getenv("PGHOST"), "127.0.0.1")
	port := first(os.Getenv("PGPORT"), "5432")
	user := first(os.Getenv("PGUSER"), "postgres")
	pass := os.Getenv("PGPASSWORD")
	db := first(os.Getenv("PGDATABASE"), "podgres")
	listen := first(os.Getenv("REPLICATOR_LISTEN"), ":5435")

	if pass == "" {
		return nil, fmt.Errorf("PGPASSWORD is required")
	}

	return &Config{
		ListenAddr: listen,
		PGHost:     host,
		PGPort:     port,
		PGUser:     user,
		PGPassword: pass,
		PGDatabase: db,
	}, nil
}

func first(values ...string) string {
	for _, v := range values {
		if v != "" {
			return v
		}
	}
	return ""
}
