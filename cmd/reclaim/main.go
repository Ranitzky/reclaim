package main

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"
	_ "time/tzdata"

	"reclaim/internal/reclaim"
	"reclaim/web"
)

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
	worker := make(chan struct{})
	go func() {
		defer close(worker)
		a.RunReminders(ctx)
	}()
	server := &http.Server{
		Addr: env("RECLAIM_ADDR", ":8080"), Handler: a,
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
	<-worker
	if errors.Is(err, http.ErrServerClosed) {
		return nil
	}
	return err
}
