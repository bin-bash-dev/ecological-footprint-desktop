//go:build windows

package main

import (
	"errors"
	"strings"
	"unsafe"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"
)

const webView2ClientID = "{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}"

func validWebView2Version(version string) bool {
	trimmed := strings.TrimSpace(version)
	return trimmed != "" && trimmed != "0.0.0.0"
}

func ensureWebView2() error {
	locations := []struct {
		root registry.Key
		path string
	}{
		{registry.CURRENT_USER, `SOFTWARE\Microsoft\EdgeUpdate\Clients\` + webView2ClientID},
		{registry.LOCAL_MACHINE, `SOFTWARE\Microsoft\EdgeUpdate\Clients\` + webView2ClientID},
		{registry.LOCAL_MACHINE, `SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\` + webView2ClientID},
	}
	for _, location := range locations {
		key, err := registry.OpenKey(location.root, location.path, registry.QUERY_VALUE)
		if err != nil {
			continue
		}
		version, _, err := key.GetStringValue("pv")
		key.Close()
		if err == nil && validWebView2Version(version) {
			return nil
		}
	}
	return errors.New("未检测到 Microsoft Edge WebView2 Runtime。请在 Windows 10/11 64 位系统安装或修复 WebView2 后重新打开。官方下载地址：https://go.microsoft.com/fwlink/p/?LinkId=2124703")
}

func showDesktopError(title, message string) {
	user32 := windows.NewLazySystemDLL("user32.dll")
	messageBox := user32.NewProc("MessageBoxW")
	titlePointer, _ := windows.UTF16PtrFromString(title)
	messagePointer, _ := windows.UTF16PtrFromString(message)
	messageBox.Call(0, uintptr(unsafe.Pointer(messagePointer)), uintptr(unsafe.Pointer(titlePointer)), 0x30)
}
