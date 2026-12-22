---
title: "printf 只执行了一次，为什么 fork 之后出现了 8 个 hello？"
date: 2026-12-22 18:38:01
categories:
  - Linux
tags:
  - Linux
  - 进程管理
  - C 语言
  - 标准 I/O
description: "同样三次 fork，把 printf 挪到前面，为什么仍然打印八次？跟着 glibc 缓冲区里的 5 个字节，比较换行、重定向和 fflush 的结果。"
cover: false
top_img: /img/default_top_img.jpg
toc: true
toc_number: false
verbatim_markdown: true
---

把 `printf("hello")` 放在三次 `fork()` **后面**，终端里出现了 8 个 `hello`。这很好理解，最后有 8 个进程走到了这一行。

现在把它移到第一次 `fork()` **前面**，让这行代码只执行一次。

```c
#include <stdio.h>
#include <unistd.h>

int main(void) {
    printf("hello");
    fork();
    fork();
    fork();
    return 0;
}
```

在 Linux 终端里试一下，结果竟然没变。

```text
hellohellohellohellohellohellohellohello
```

如果在 `hello` 后面加一个 `\n`，终端里就只剩一行。更有意思的是，把这个带换行的版本重定向到文件，打开文件一看，又有 8 行。

<!-- more -->

要讲清这个现象，得把两个时刻分开看。**程序什么时候执行了 `printf()`？这些字节又是什么时候交给内核的？**

下文假设三轮 `fork()` 均成功、输出正常，程序使用默认缓冲设置。实验环境为 Linux、glibc 2.41。文末给出了可复现的完整代码。

## 1. 先数进程，再数代码执行次数

一次成功的 `fork()` 会创建一个子进程。原进程从调用处拿到子进程的 PID，子进程在同一处拿到 0。两者都从这次调用返回的位置继续执行。

以第一轮为例，原进程已经执行过 `printf("hello")`。子进程接下来会执行第二个 `fork()`，不会回到 `main()` 开头再执行一次 `printf()`。

| 执行位置 | 到达这里的进程数 | 这一行发生了什么 |
| --- | ---: | --- |
| `printf("hello")` | 1 | 执行 1 次打印语句 |
| 第一个 `fork()` | 1 | 创建 1 个子进程 |
| 第二个 `fork()` | 2 | 创建 2 个子进程 |
| 第三个 `fork()` | 4 | 创建 4 个子进程 |
| `return 0` | 8 | 8 个进程分别正常退出 |

所以，三行 `fork()` 合计调用了 **1 + 2 + 4 = 7 次**，加上最初的进程，整个运行过程共有 **8 个进程**。这张表按代码位置计数，调度器无需让所有进程同步进入下一轮。

再看最后一行。既然 8 个进程都会执行 `return 0`，退出时究竟做了什么？

## 2. 从第一次 fork 前的 5 个字节看起

在 C 语言里，`printf("hello")` 向标准输出流 `stdout` 写入 5 个字节。为了减少频繁的小块写入，C 标准库可以先把这些字节留在进程内存里，等到合适的时机再交给内核。

这里很容易混淆三个名字。

| 名字 | 在哪里 | 在这个例子里负责什么 |
| --- | --- | --- |
| `stdout` | 用户态，类型为 `FILE *` | 指向标准输出流，流对象管理缓冲区及其读写位置 |
| `1`，即 `STDOUT_FILENO` | 当前进程文件描述符表的索引 | 标识标准输出所用的文件描述符 |
| `struct file` | Linux 内核 | 表示一次打开的文件实例，保存文件状态标志等信息，普通文件的当前偏移量也在这里 |

当标准输出连着终端时，glibc 通常采用**行缓冲**。这条短消息没有换行，也没有填满缓冲区。于是第一次 `fork()` 执行前，`printf()` 已经返回，`hello` 还在用户态等着写出。

只看第一次 `fork()` 刚返回的瞬间，父子进程的关系如下。

```mermaid
flowchart TD
    P["父进程的 stdout<br/>待写 hello，5 字节"] --> A["父进程的 fd 1"]
    C["子进程的 stdout<br/>待写 hello，5 字节"] --> B["子进程的 fd 1"]
    A --> F["内核中同一个 struct file"]
    B --> F
    F --> T["终端或重定向目标"]
```

这里有两件事同时成立。

- **缓冲区各自独立。** 子进程继承了父进程的内存内容，包括那 5 个字节，以及“还有 5 个字节没写”的状态。父进程刷新自己的缓冲区，不会清空子进程的缓冲区。
- **输出目标仍然共享。** 父子进程各有一张文件描述符表。继承来的两个 fd 1 指向同一个内核打开文件描述，所以两份内容会写到同一个地方。

Linux 通常通过写时复制（Copy-on-Write，COW）实现普通私有内存的这种继承。起初，两个进程可以共用同一物理页，写入时内核再按需处理页面复制。即便物理页暂时共享，两个进程看到的缓冲区状态从一开始就可以独立改变。

回到原程序。每次 `fork()` 发生时，调用它的进程都还有 5 字节待写。三轮之后，共有 8 个进程各自带着一份 `hello` 走到 `return 0`。

从 `main()` 正常返回会执行与 `exit()` 相应的清理过程，其中就包括刷新标准 I/O 输出流。每个进程都把自己的 5 个字节写出，合计 **8 × 5 = 40 字节**。没有换行符，所以它们连在一起。

## 3. 换行和 fflush 为什么有时效果不同

在第一次 `fork()` 前，分别尝试下面三种写法。

| 写法 | 连接终端时看到的结果 | 重定向到普通文件时的结果 |
| --- | --- | --- |
| `printf("hello");` | 8 个，连在一起 | 8 个，共 40 字节 |
| `printf("hello\n");` | 1 行 | 8 行，共 48 字节 |
| `printf("hello"); fflush(stdout);` | 1 个 | 1 个，共 5 字节 |

**换行的效果取决于缓冲方式。** 终端上的行缓冲遇到 `\n` 就会刷新。这时 6 个字节已经交给内核，后续子进程继承的待写字节数是 0。

重定向到普通文件或接入管道后，glibc 通常使用**全缓冲**。换行符只是第 6 个字节，这么短的内容还不足以填满缓冲区。每个进程退出时都写出 `hello\n`，所以文件里有 8 行，长度为 8 × 6 = 48 字节。

**显式调用 `fflush(stdout)` 可以控制刷新的时机。** 它成功返回时，标准输出流中之前待写的数据已经交给底层写入接口。把它放在第一次 `fork()` 前，无论输出目标是什么，后续进程都不会再继承那份待写的 `hello`。

如果输出目标是磁盘文件，`fflush()` 成功只说明这一步用户态刷新完成。数据是否已经持久化到存储设备，涉及另一层问题，例如是否需要调用 `fsync()`。

> 可移植性提醒：POSIX 对多个进程通过各自的流访问同一个打开文件描述有协调要求。若父子进程都会使用该输出流，带着未刷新的缓冲数据直接 `fork()` 并让双方正常退出，可能违反这些要求，行为未定义。表中的重复输出是 Linux/glibc 上的实验现象。实际程序应在分叉前按要求刷新输出流，并协调后续访问。

## 4. 动手验证，直接看缓冲区里还有几个字节

只看终端输出，无法区分“8 个进程各执行一次打印”和“1 次打印留下了 8 份待写数据”。glibc 提供了一个适合做实验的函数 `__fpending(stdout)`，可以直接读出当前字节流还有多少字节没写出去。

把下面的程序保存为 `forkbuf.c`。它支持四种模式，默认使用 `before`。加上编译选项 `-DPROBE` 后，程序还会把缓冲区状态写到标准错误，方便单独收集。

```c
#define _POSIX_C_SOURCE 200809L
#include <errno.h>
#include <stdio.h>
#include <sys/wait.h>
#include <unistd.h>

#ifdef PROBE
#include <stdio_ext.h>
static void probe(const char *stage) {
    fprintf(stderr, "%s pid=%ld tty=%d line=%d pending=%zu\n",
            stage, (long)getpid(), isatty(STDOUT_FILENO),
            !!__flbf(stdout), __fpending(stdout));
}
#else
#define probe(stage) ((void)0)
#endif

int main(int argc, char **argv) {
    char mode = argc > 1 ? argv[1][0] : 'b';

    if (mode == 'n')
        printf("hello\n");
    else if (mode != 'a')
        printf("hello");

    if (mode == 'f' && fflush(stdout) == EOF) {
        perror("fflush");
        return 1;
    }

    probe("before");
    for (int i = 0; i < 3; i++) {
        if (fork() == -1) {
            perror("fork");
            return 1;
        }
    }

    probe("after");
    if (mode == 'a')
        printf("hello");

    // 每个进程等自己的直接子进程，方便 Shell 在全部输出完成后再统计
    while (wait(NULL) != -1 || errno == EINTR) {}
    return 0;
}
```

最后的 `wait()` 循环让每个进程等完自己的直接子进程。这样最初的进程返回时，其他进程也已经退出，可以立即统计文件大小。原题没有等待逻辑，在交互式终端上，Shell 提示符有可能先于部分子进程的输出出现。

### 4.1 比较四种写法

在交互式终端中执行下面的命令。额外的 `echo` 用来让下一条命令另起一行。

```bash
cc -std=c11 -Wall -Wextra forkbuf.c -o forkbuf

./forkbuf before; echo
./forkbuf newline
./forkbuf flush; echo
./forkbuf after; echo
```

四次运行依次得到以下结果。

```text
hellohellohellohellohellohellohellohello
hello
hello
hellohellohellohellohellohellohellohello
```

第一行和第四行完全一样。第一行来自分叉前 1 次 `printf()`，第四行来自分叉后 8 次 `printf()`。下一步可以把这两个过程区分开。

### 4.2 让每个进程报告自己的待写字节数

```bash
cc -std=c11 -Wall -Wextra -DPROBE forkbuf.c -o probe
./probe before 2> before.log
echo
cat before.log
```

这里只重定向了 fd 2，保留 fd 1 与终端的连接。下面是一次实际运行的记录，PID 和行序每次可能不同。

```text
before pid=13 tty=1 line=1 pending=5
after pid=15 tty=1 line=1 pending=5
after pid=14 tty=1 line=1 pending=5
after pid=18 tty=1 line=1 pending=5
after pid=13 tty=1 line=1 pending=5
after pid=19 tty=1 line=1 pending=5
after pid=17 tty=1 line=1 pending=5
after pid=20 tty=1 line=1 pending=5
after pid=16 tty=1 line=1 pending=5
```

`tty=1` 表示 fd 1 连着终端，`line=1` 表示流已启用行缓冲。重点看最后一列。分叉前只有 PID 13 报告了 5 字节待写，分叉后有 8 个不同的 PID 报告了同样的 5 字节，其中也包括原来的 PID 13。

再把参数换成 `after`。

```bash
./probe after 2> after.log
echo
cat after.log
```

此时 8 条 `after` 记录的 `pending` 都是 0。探针放在循环结束之后、最后那条 `printf()` 之前。每个进程到达探针时手里都是空的，接下来才各自执行打印。这正好解释了两种写法为什么输出相同。

### 4.3 只换输出目标，观察换行符的效果

```bash
./probe newline 2> term.log
./probe newline > result.txt 2> file.log

head -n 1 term.log
head -n 1 file.log
wc -l -c result.txt
```

一次实测结果如下。

```text
before pid=44 tty=1 line=1 pending=0
before pid=53 tty=0 line=0 pending=6
8 48 result.txt
```

两次执行的是同一个二进制文件。第一条记录里，换行已经把终端输出刷新了。第二条记录里，6 字节完整地留在缓冲区，等待被后续进程继承。

这里还有一个容易踩的坑。为了统计终端输出，有人会直接加上 `wc -l`。

```bash
./forkbuf newline | wc -l
```

结果是 `8`。管道左边程序的标准输出已经接到了管道上，默认缓冲方式也随之改变。**用管道数行，测到的是程序向管道输出时的行为。**

## 5. 回到实际程序，刷新应该放在哪一行

假设一个服务要先打印一条启动日志，再创建工作进程。开发时在终端里只看到一条，交给日志采集器后却出现多条。可以先检查启动日志写入后、创建工作进程前，有没有数据留在用户态缓冲区。

对于这里的单线程 C 程序，如果启动日志只应输出一次，可以这样写。

```c
if (printf("starting workers\n") < 0 || fflush(stdout) == EOF) {
    perror("startup log");
    return 1;
}

// 从这里开始创建工作进程
```

如果子进程接下来要执行另一个程序，成功的 `exec` 会替换原有用户空间，旧的 stdio 缓冲区也随之消失。若 `exec` 失败，子进程通常在必要的错误处理后调用 `_exit()`，避免运行从父进程继承的退出处理函数和刷新旧缓冲区。也要记住，`_exit()` 会跳过子进程自己尚未刷新的 stdio 输出。

最后留一道变式。仍然假设所有调用成功，使用开头实验的默认环境。

```c
printf("hello");
fork();
fflush(stdout);
fork();
fork();
return 0;
```

这次会看到几个 `hello`？

第一次 `fork()` 时还有 5 字节待写。随后父子进程各自执行一次 `fflush(stdout)`，合计写出 **2 个** `hello`。后两轮复制的缓冲区都已经空了。即便某个进程在另一个进程刷新之前就继续创建子进程，也不会影响这个推断。

下次再碰到类似的题，可以先在每个 `fork()` 旁边写一句注释，标出**这个进程此刻还有多少字节没写出去**。再顺着每条执行路径，找出它们在哪里被刷新或丢弃。

## 参考资料

- [fork(2)](https://man7.org/linux/man-pages/man2/fork.2.html) 介绍进程的返回值、地址空间、写时复制和文件描述符继承。
- [stdout(3)](https://man7.org/linux/man-pages/man3/stdout.3.html) 和 [stdio(3)](https://man7.org/linux/man-pages/man3/stdio.3.html) 介绍标准流、文件描述符和默认缓冲方式。
- [stdio_ext(3)](https://man7.org/linux/man-pages/man3/stdio_ext.3.html) 说明实验使用的 glibc 扩展 `__fpending()` 和 `__flbf()`。
- [fflush(3)](https://man7.org/linux/man-pages/man3/fflush.3.html)、[exit(3)](https://man7.org/linux/man-pages/man3/exit.3.html) 和 [_exit(2)](https://man7.org/linux/man-pages/man2/_exit.2.html) 说明刷新与进程退出的关系。
- [POSIX §2.5.1，文件描述符与标准 I/O 流的交互](https://pubs.opengroup.org/onlinepubs/9799919799/functions/V2_chap02.html#tag_15_05_01) 规定多个句柄访问同一打开文件描述时的协调要求。
