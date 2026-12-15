package main

import "fmt"

type Device struct {
    ID      int
    Healthy bool
}

func report(devices []Device, used map[int]bool) {
    healthy := 0
    var free []int
    for _, d := range devices {
        if !d.Healthy {
            continue
        }
        healthy++
        if !used[d.ID] {
            free = append(free, d.ID)
        }
    }
    fmt.Printf("Capacity=%d Allocatable=%d Free=%v\n",
        len(devices), healthy, free)
}

func main() {
    devices := make([]Device, 8)
    for i := range devices {
        devices[i] = Device{ID: i, Healthy: true}
    }
    // 只保留三个长期运行的任务，故障卡上的任务已退出。
    used := map[int]bool{0: true, 1: true, 2: true}
    report(devices, used)

    health := make(chan *Device)
    go func() {
        health <- &devices[3] // 模拟监听方定位到 GPU 3
    }()

    d := <-health            // 模拟 ListAndWatch 接收
    d.Healthy = false
    report(devices, used)
}
