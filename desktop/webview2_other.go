//go:build !windows

package main

func ensureWebView2() error { return nil }

func showDesktopError(title, message string) {}
