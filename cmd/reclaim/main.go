package main

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"sync"
	"syscall"
	"time"
	_ "time/tzdata"

	"reclaim/internal/reclaim"
	"reclaim/web"
)

// Set by the publishing workflow for official container images.
var revision string

func env(name, fallback string) string {
	if value := os.Getenv(name); value != "" {
		return value
	}
	return fallback
}

func main() {
	if err := run(); err != nil {
		slog.Error("Reclaim stopped", "error", err)
		os.Exit(1)
	}
}

func run() error {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	a, err := reclaim.Open(env("RECLAIM_DATA", "./data"), env("TZ", "Europe/Berlin"), web.Assets())
	if err != nil {
		return err
	}
	defer a.Close()
	var workers sync.WaitGroup
	workers.Go(func() { a.RunReminders(ctx) })
	workers.Go(func() { a.CheckForUpdates(ctx, revision) })
	server := &http.Server{
		Addr: env("RECLAIM_ADDR", ":7575"), Handler: a,
		ReadHeaderTimeout: 5 * time.Second, IdleTimeout: 60 * time.Second,
	}
	result := make(chan error, 1)
	go func() {
		slog.Info("Reclaim listening", "address", server.Addr)
		result <- server.ListenAndServe()
	}()
	select {
	case err = <-result:
		stop()
	case <-ctx.Done():
		shutdown, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		err = server.Shutdown(shutdown)
	}
	workers.Wait()
	if errors.Is(err, http.ErrServerClosed) {
		return nil
	}
	return err
}
