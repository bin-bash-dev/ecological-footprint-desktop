//go:build windows

package main

import "testing"

func TestValidWebView2Version(t *testing.T) {
	tests := []struct {
		version string
		valid   bool
	}{
		{"", false},
		{"   ", false},
		{"0.0.0.0", false},
		{" 0.0.0.0 ", false},
		{"120.0.1.0", true},
		{" 120.0.1.0 ", true},
	}
	for _, test := range tests {
		if got := validWebView2Version(test.version); got != test.valid {
			t.Errorf("validWebView2Version(%q) = %v, want %v", test.version, got, test.valid)
		}
	}
}
