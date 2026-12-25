package main

import (
	"log"

	"github.com/egoist/mygo"
)

func main() {
	if err := ensureWebView2(); err != nil {
		showDesktopError("无法启动生态足迹课堂", err.Error())
		log.Fatal(err)
	}
	mygo.App.WhenReady(func() {
		window := mygo.NewWindow(mygo.WindowOptions{
			Title: "生态足迹课堂",
			URL:   "/",
			Width: 1280, Height: 720, UseContentSize: true,
			MinWidth: 960, MinHeight: 600,
		})
		window.Page().OnDownloadDone(func(download *mygo.Download) {
			if download.Err != nil {
				log.Printf("download failed: %v", download.Err)
				return
			}
			mygo.Shell.ShowItemInFolder(download.Path)
		})
	})
	if err := mygo.App.Run(); err != nil {
		showDesktopError("生态足迹课堂运行失败", err.Error())
		log.Fatal(err)
	}
}
