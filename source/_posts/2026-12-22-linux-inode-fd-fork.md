---
title: "日志删了，谁还在写？从 inode 和文件描述符讲到 fork、exec 与 wait"
date: 2026-12-22 18:38:02
categories:
  - Linux
tags:
  - 文件系统
  - 进程管理
  - Linux
  - Kubernetes
description: "从一次日志轮转追踪 FD 3 的去向，观察父子进程如何共享文件偏移、继承打开引用，以及删除文件后如何排查 PVC 空间占用。"
cover: false
top_img: /img/default_top_img.jpg
toc: true
toc_number: false
verbatim_markdown: true
---

一个服务把日志写到 `app.log`。为了切分日志，你把它改名为 `app.log.1`，又创建了一个空的 `app.log`。几分钟后，新文件还是空的，旧文件却又涨了几百 MB。你删除旧文件，磁盘用量还在涨。

更奇怪的是，主进程明明已经关闭了日志文件，`lsof` 却显示一个工作进程还在写它。翻遍工作进程的代码，你也没找到打开这个文件的地方。

要解释这件事，只需要沿着两个问题往下查。

1. **这个文件还有几个名字？** 查目录项和 inode 的硬链接计数。
2. **哪些进程还在使用它？** 查进程的文件描述符，再看它们从哪里继承而来。

这两个问题可以有完全不同的答案。一个文件可以有两个名字却没人打开，也可以已经没有名字，仍有两个进程在写它。

<!-- more -->

> 实验环境为 Linux、Bash、GNU coreutils、GCC、lsof 和 Python 3.12。文中的 PID、inode 编号和临时目录名取自各个实验的运行结果，你的机器上通常会不同。实验使用临时文件，不需要改动服务的真实日志。

## 1. 从一个文件的两个名字开始

先在终端里运行下面这段命令。外层括号让实验在子 Shell 中执行，结束后仍停留在原来的目录。

```bash
(
    set -eu
    d=$(mktemp -d)
    cd "$d"
    echo hello > a.txt
    ln a.txt b.txt
    stat -c '%n inode=%i links=%h' a.txt b.txt
    rm a.txt
    stat -c '%n inode=%i links=%h' b.txt
    cat b.txt
    rm b.txt
    cd /
    rmdir "$d"
)
```

```text
a.txt inode=37 links=2
b.txt inode=37 links=2
b.txt inode=37 links=1
hello
```

`ln a.txt b.txt` 给同一个普通文件增加了一个名字。两个目录项都指向 inode 37，地位相同。删除 `a.txt` 后，`b.txt` 仍然能读到 `hello`，硬链接计数 `nlink` 从 2 减到 1。

现在换一个操作。如果两个进程各自打开 `b.txt` 一次，`nlink` 会从 1 变成 3 吗？

**还是 1。** `nlink` 统计指向这个普通文件的硬链接数量。进程调用 `open()`，增加的是对打开文件的引用，不会在目录里多出两个名字。

## 2. 一次 open() 留下了什么

设想服务启动时调用 `open("app.log", O_WRONLY | O_APPEND)`，成功返回整数 3。之后每写一行日志，调用的都是 `write(3, buf, len)`。第二个调用里已经没有 `app.log` 这个字符串了。

```mermaid
flowchart TD
    A["目录中的名字 app.log"] -->|"路径查找"| I["inode 25"]
    P["服务进程"] --> D["进程 FD 表中的第 3 项"]
    D --> O["打开文件对象 struct file"]
    O -->|"引用"| I
    I --> B["文件数据"]
```

图中省略了挂载点和 dentry 等 VFS 细节。读图时，先分清下面三层。

| 层次 | 记录了什么 | 可以回答什么问题 |
| --- | --- | --- |
| 文件描述符（FD） | 进程 FD 表里的一个编号 | 这个进程调用 `write(3, …)` 时用哪个对象？ |
| 打开文件对象（open file description） | 本次打开的当前偏移量、追加写等状态，对应 Linux 的 `struct file` | 上次读到哪里？下次是否追加写？ |
| inode | 文件大小、权限、硬链接计数等元数据 | 两个名字是否对应同一个文件？还剩几个名字？ |

同一时刻在常规本地文件系统上比较文件身份，要把设备号 `st_dev` 和 inode 号 `st_ino` 放在一起看。不同文件系统可能恰好都有一个 inode 25。同理，两个进程里都出现 FD 3，也无法据此判断它们打开了同一份文件。

### 改名后，下一条日志写到哪里

假设服务一直持有 FD 3，日志轮转发生在同一个目录中。

| 时刻 | `app.log` 指向 | `app.log.1` 指向 | 服务通过 FD 3 写到 |
| --- | --- | --- | --- |
| 服务打开日志 | inode 25 | 不存在 | inode 25 |
| `mv app.log app.log.1` | 不存在 | inode 25 | inode 25 |
| `touch app.log` | inode 26 | inode 25 | inode 25 |
| `rm app.log.1` | inode 26 | 不存在 | inode 25 |

同一文件系统内，`rename()` 保留已有的打开引用。直到服务重新打开 `app.log` 并切换写入目标，新日志才会进入 inode 26。直接删除旧名字也不会让 FD 3 自动改指新文件。

### 在 Bash 里复现一次日志轮转

把下面的代码保存为 `log_demo.sh`，执行 `bash log_demo.sh`。这里的 `exec 3>>app.log` 只给当前 Bash 设置重定向，`echo … >&3` 将这次输出写到 FD 3。

```bash
set -eu
d=$(mktemp -d)
cd "$d"
exec 3>>app.log
echo before >&3
mv app.log app.log.1
touch app.log
echo after >&3

stat -c '%n inode=%i links=%h bytes=%s' app.log app.log.1
cat app.log.1

rm app.log.1
echo more >&3
readlink /proc/$$/fd/3
stat -Lc 'inode=%i links=%h bytes=%s' /proc/$$/fd/3
lsof -a -p "$$" +L1
exec 3>&-
rm app.log
cd /
rmdir "$d"
```

在删除旧日志之前，`stat` 和 `cat` 输出如下。

```text
app.log inode=26 links=1 bytes=0
app.log.1 inode=25 links=1 bytes=13
before
after
```

删除后，脚本又通过 FD 3 写入了 `more` 和一个换行符。`readlink` 和 `stat -L` 给出了最直接的证据。

```text
/tmp/tmp.5eC9sdwMQr/app.log.1 (deleted)
inode=25 links=0 bytes=18
```

**同一个 inode 25，名字从一个变成零个，大小却从 13 字节增加到了 18 字节。** `/proc/$$/fd/3` 让我们从当前 Bash 的 FD 表找到这个文件。`stat -L` 跟随该链接，检查它指向的对象。

对于这里的普通本地文件，最后一个名字被删除后，只要还有打开引用，文件数据就会继续保留。脚本末尾的 `exec 3>&-` 关闭 Bash 的 FD 3。如果没有其他持有者或仍有效的文件映射，文件系统就可以回收空间。

## 3. 看懂 lsof +L1，找到还在写的进程

`df` 从文件系统取得空间统计，`du` 遍历指定目录中能找到的文件。一个已经没有目录项的文件，仍可能计入前者，却不会被后者遍历到。确认比较的是同一文件系统、同一范围后，可以先查这一类文件。

```bash
lsof +L1
# 若要查看其他用户的进程，且有相应权限，可用 sudo lsof +L1
```

`lsof` 是 list open files 的缩写。`+L` 显示硬链接计数，后面跟数字时，筛选计数**严格小于**该数字的打开文件。因此 `+L1` 表示 `nlink < 1`，即 `nlink == 0`。`sudo` 用于获得查看其他用户进程所需的权限，检查自己的 Bash 通常不需要。

上一个实验用 `-a -p "$$" +L1` 把范围限定在当前 Bash。`-p` 选择 PID，`-a` 要求 PID 条件和链接数条件同时满足。以下输出缩短了临时目录名。

```text
COMMAND PID  USER FD TYPE DEVICE SIZE/OFF NLINK NODE NAME
bash      2 agent 3w  REG   0,39       18     0   25 /tmp/.../app.log.1 (deleted)
```

从左到右读这行输出，PID 为 2 的 Bash 通过 FD 3 以写模式（`w`）打开了普通文件（`REG`）。它的大小是 18 字节，硬链接数是 0，inode 号是 25。这里的 `3w` 说明它**有写入能力**。判断是否持续写入，可以间隔几秒对比同一个文件的大小。

到这里还剩一个疑问。如果主进程已经关掉 FD 3，为什么工作进程还能接着写？要回答它，先看 `fork()` 到底复制了什么。

## 4. 一次 fork()，为什么两个分支都会执行

把下面的代码保存为 `fork_demo.c`。先猜三个数字。`Before fork` 打印几次？`End` 打印几次？最后父进程看到的 `a` 是多少？

```c
#define _POSIX_C_SOURCE 200809L
#include <stdio.h>
#include <stdlib.h>
#include <sys/wait.h>
#include <unistd.h>

int main(void) {
    int a = 10;
    printf("Before fork, PID=%ld\n", (long)getpid());
    fflush(stdout);

    pid_t pid = fork();
    if (pid < 0) {
        perror("fork");
        return EXIT_FAILURE;
    }
    if (pid == 0) {
        a = 20;
        printf("Child, fork=%ld, a=%d\n", (long)pid, a);
    } else {
        printf("Parent, fork=%ld, a=%d\n", (long)pid, a);
        if (waitpid(pid, NULL, 0) == -1) {
            perror("waitpid");
            return EXIT_FAILURE;
        }
    }

    printf("End, PID=%ld, a=%d\n", (long)getpid(), a);
    return 0;
}
```

编译后把标准输出重定向到文件，稍后会用到这一点。

```bash
gcc -std=c11 -Wall -Wextra -O0 fork_demo.c -o fork_demo
./fork_demo > result.txt
cat result.txt
```

一次运行得到的内容如下。

```text
Before fork, PID=12
Child, fork=0, a=20
End, PID=13, a=20
Parent, fork=13, a=10
End, PID=12, a=10
```

`fork()` 成功时，父子进程都从这次调用之后继续执行。内核让两个进程看到不同的返回值，程序用它来决定各自走哪条分支。

| 执行者 | `getpid()` | `fork()` 的返回值 | 执行的代码 |
| --- | ---: | ---: | --- |
| 父进程 | 12 | 13，即子进程 PID | 进入 `else`，等待子进程 |
| 子进程 | 13 | 0 | 进入 `if`，把 `a` 改成 20 |

注意子进程自己的 PID 是 13。数字 0 只是它看到的 `fork()` 返回值。若创建失败，原进程会收到 -1，也就没有子进程执行另一条分支。

在这段代码里，`Before fork` 执行一次且已刷新，`End` 则由两个进程各执行一次。父进程的 `waitpid()` 保证它在子进程退出之后才执行最后一行打印。至于父子进程谁先获得 CPU，不能凭这一次的输出判断。

### 为什么去掉 fflush 后，第一行可能打印两次

删掉 `fflush(stdout);`，重新编译，仍然用 `> result.txt` 重定向。这里是另一次运行的结果。

```text
Before fork, PID=21
Child, fork=0, a=20
End, PID=22, a=20
Before fork, PID=21
Parent, fork=22, a=10
End, PID=21, a=10
```

留意两个 `Before fork` 的 PID，**两行都是 21**。这说明文本在创建子进程前就已经生成了。

标准输出重定向到普通文件时，C 标准库通常采用全缓冲。第一条 `printf` 把格式化好的文字放进用户态缓冲区。`fork()` 之后，父子进程各自拥有这段缓冲区的副本。两边正常从 `main` 返回时，又各自刷新了一次。

终端上的标准输出通常使用行缓冲，换行就可能已经触发刷新。因此，直接运行和重定向到文件可能看到不同结果。

### 子进程改了 a，父进程为什么仍然读到 10

普通局部变量 `a` 位于进程的私有地址空间。子进程对它的修改不会改变父进程看到的值。Linux 通常用写时复制（Copy-on-Write，COW）实现这种隔离。

```mermaid
flowchart TD
    subgraph Initial["刚完成 fork，普通私有页可暂时共享"]
        P["父进程的虚拟页"] --> A["物理页 A，a 为 10"]
        C["子进程的虚拟页"] --> A
    end
    subgraph Changed["子进程写入该页后"]
        P2["父进程的虚拟页"] --> A2["原物理页，a 为 10"]
        C2["子进程的虚拟页"] --> B["独立物理页，a 为 20"]
    end
    A -.->|"示意一次写时复制"| B
```

这是按页简化的示意图。内核按内存页处理写时复制，同一页中其他数据的写入也可能更早触发复制。显式建立的共享映射（如 `MAP_SHARED`）有不同的语义。

**如果父进程占了 100 GB，机器只剩 10 GB 可用内存，fork 一定失败吗？** 仅凭这两个数字无法判断。先区分 100 GB 是虚拟地址空间、常驻内存，还是私有可写内存，再分两个阶段看。

- 创建时，Linux 通常允许共享现有数据页，但仍要为子进程创建内核结构、复制必要的页表。严格的内存承诺检查也可能让 `fork()` 直接失败。
- 创建后，如果父子进程继续写大量私有页，实际占用才可能迅速增加。在容器中还要留意 cgroup 内存上限，宿主机有空闲内存也可能触发组内 OOM。

## 5. 为什么变量各改各的，读文件却接着往下读

准备一个内容为 `ABCDEFGHIJ` 的文件，先打开它，再 `fork()`。父子进程各读 5 个字节。假设子进程先读到了 `ABCDE`，父进程会读到什么？

```mermaid
flowchart TD
    subgraph S["先 open，再 fork"]
        P["父进程 FD 3"] --> O["同一个 struct file，共享 offset"]
        C["子进程 FD 3"] --> O
        O --> I["同一个 inode"]
    end
    subgraph T["先 fork，再各自 open 同一文件"]
        P2["父进程 FD 3"] --> O1["struct file A，独立 offset"]
        C2["子进程 FD 3"] --> O2["struct file B，独立 offset"]
        O1 --> I2["同一个 inode"]
        O2 --> I2
    end
```

`fork()` 复制了 FD 表，父子进程各有一份表。复制后，两张表里的对应条目依然引用同一个打开文件对象。**偏移量保存在这个对象里**，所以子进程读过 5 字节之后，父进程会从第 6 个字节开始读。

用 Python 的 `os.read` 直接做实验，可以避免 Python 文本流预读让结果变复杂。把代码保存为 `shared_offset.py`，运行 `python3 shared_offset.py`。

```python
import os
import tempfile

with tempfile.TemporaryFile() as f:
    fd = f.fileno()
    os.write(fd, b"ABCDEFGHIJ")
    os.lseek(fd, 0, os.SEEK_SET)

    pid = os.fork()
    if pid == 0:
        print("child", os.read(fd, 5), flush=True)
        os._exit(0)

    os.waitpid(pid, 0)
    print("parent offset", os.lseek(fd, 0, os.SEEK_CUR))
    print("parent", os.read(fd, 5))
```

```text
child b'ABCDE'
parent offset 5
parent b'FGHIJ'
```

`os.lseek(fd, 0, os.SEEK_CUR)` 从当前位置移动 0 字节，恰好可以读取当前偏移量。父进程一次都没读过，偏移量却已经是 5。

这里用 `waitpid` 固定了顺序。如果去掉等待，在现代 Linux 上，假设两次普通文件 `read` 都成功读取 5 字节，父子进程谁拿到前半段取决于调度。如果改成各自独立调用 `open()` 打开同一文件，两边都会从头读到 `ABCDE`。

| 操作 | 是否共享打开文件对象 | 是否共享当前偏移量 |
| --- | --- | --- |
| 对同一路径连续 `open()` 两次 | 否 | 否 |
| 分别 `open()` 同一文件的两个硬链接 | 否 | 否 |
| 用 `dup()` 复制已有 FD | 是 | 是 |
| 打开文件后 `fork()`，使用继承的 FD | 是 | 是 |

现在可以回答开头的问题了。父进程执行 `close(3)`，只会摘掉自己 FD 表里的第 3 项。子进程的表项仍然存在，依旧可以通过它读写文件。

## 6. 更进一步，子进程换了程序，还能读旧日志吗

假设一个 Agent 启动工作进程，随后工作进程通过 `execve()` 加载另一个程序。新程序没有打开日志的代码，却可能继续持有旧的 FD。

`fork()` 创建子进程，`execve()` 则让当前进程加载新程序，成功后 PID 不变。一个 FD 能否跨过这一步，取决于它是否设置了执行时关闭标志 `FD_CLOEXEC`。设了该标志，成功执行新程序时就关闭。没有设置，则通常保留。

Python 3.4 起，`os.open()` 创建的 FD 默认不会跨新程序执行保留，但仍能通过 `os.fork()` 传给子进程。下面专门调用 `os.set_inheritable(fd, True)` 让日志 FD 留下来，观察整个过程。

```mermaid
sequenceDiagram
    participant P as 父进程
    participant C as 子进程
    participant K as Linux 内核
    P->>K: 打开日志并删除文件名
    P->>C: fork，子进程继承 FD
    P->>K: 关闭父进程的 FD
    P->>C: 通过管道通知可以继续
    C->>K: exec，保留日志 FD
    K-->>C: 同一 PID 运行新程序
    C->>K: 读取日志，随后退出
    K-->>P: waitid 观察退出状态
    P->>K: waitpid 回收子进程
```

把下面的程序保存为 `lifecycle.py`，在 Linux 终端用 `python3 lifecycle.py` 运行。代码稍长，先抓住两处同步。

- `os.pipe()` 创建一条管道。父进程先关日志 FD，再写入一个字节。子进程收到这个字节才继续，排除了“子进程抢先读取”的可能。
- `waitid(..., WEXITED | WNOWAIT)` 等到子进程退出，但把退出状态留在那里。这样可以稳定观察僵尸进程，无需猜测该 `sleep` 多久。

```python
import os
import sys
import tempfile

worker = """
import os, sys
fd = int(sys.argv[1])
print("after exec", os.getpid(), os.read(fd, 5), flush=True)
sys.exit(42)
"""

with tempfile.TemporaryDirectory() as d:
    path = d + "/app.log"
    fd = os.open(path, os.O_CREAT | os.O_RDWR, 0o600)
    os.write(fd, b"hello")
    os.lseek(fd, 0, os.SEEK_SET)
    os.set_inheritable(fd, True)
    os.unlink(path)
    r, w = os.pipe()

    pid = os.fork()
    if pid == 0:
        os.close(w)
        os.read(r, 1)
        os.close(r)
        print("before exec", os.getpid(), flush=True)
        os.execv(sys.executable, [sys.executable, "-c", worker, str(fd)])

    os.close(r)
    os.close(fd)
    print("parent closed fd", fd, flush=True)
    os.write(w, b"x")
    os.close(w)

    os.waitid(os.P_PID, pid, os.WEXITED | os.WNOWAIT)
    with open(f"/proc/{pid}/status") as status:
        print(next(s.strip() for s in status if s.startswith("State:")))
    _, status = os.waitpid(pid, 0)
    print("exit code", os.waitstatus_to_exitcode(status))
```

一次运行结果如下。

```text
parent closed fd 3
before exec 39
after exec 39 b'hello'
State:  Z (zombie)
exit code 42
```

把五行连起来看。父进程已经关闭 FD 3。子进程在 `exec` 前后的 PID 都是 7，新程序只从参数里拿到了整数 3，就能读出 `hello`。真正让读取成功的是执行新程序后仍保留的 FD 表项。单独把数字 3 发给一个无关进程，起不到这个作用。

这里的 PID 39 是内核分配的，退出码 42 是示例中 `sys.exit(42)` 主动指定的。

### 僵尸进程会继续占着这份日志吗

**不会。** 进程退出时内核已经关闭它的文件描述符。在这个例子中，日志没有其他名字和引用，文件系统此时就可以回收数据。父进程还没有执行 `waitpid()`，不妨碍这件事。

默认情况下，子进程退出后，内核暂时保留 PID、退出状态、资源使用统计等少量信息，供父进程读取。这就是 `ps` 里状态为 `Z` 的僵尸进程。父进程如果活着却一直不回收，子进程就可能以这个状态停留一个小时。显式忽略 `SIGCHLD` 或设置 `SA_NOCLDWAIT` 等情形另有规则。

由此可以区分两种故障。日志空间没有释放，去找还持有文件引用的进程。僵尸进程持续增加，去查父进程有没有正确处理退出的子进程。

## 7. 回到 Kubernetes，PVC 空间没有降下来怎么办

假设某个 Pod 把卷挂载在 `/data`，应用持续写入 `/data/app.log`。删除日志后，卷的已用空间没有下降。可以按下面的顺序查。

```bash
# 在能看到目标挂载和目标进程的 Linux 环境中执行
findmnt -T /data
df -h /data
du -xsh /data

# 显示当前环境和权限范围内可见的、硬链接数为零的打开文件
lsof +L1
```

1. **确认是哪一个卷。** `findmnt` 查看挂载来源和文件系统类型。`df` 统计文件系统，`du -x` 统计指定目录并跳过其他设备。如果 `/data` 只映射了卷的一个子目录，两者本来就可能相差很大。
2. **确认是谁在写。** 从 `lsof` 找到 PID 和 FD，假设输出为 `1234`、`3w`，就检查 `readlink /proc/1234/fd/3` 和 `stat -Lc 'dev=%d inode=%i bytes=%s' /proc/1234/fd/3`。比较两次文件大小，核对持有者是主进程还是工作进程。
3. **确认看得全不全。** 容器中的 PID 命名空间和权限会限制可见范围。本容器没有查到，不代表同一 Pod 的其他容器、其他 Pod 或其他节点没有打开该文件。精简镜像中也可能没有 `lsof`。
4. **让持有者释放引用。** 优先使用服务支持的日志重新打开机制，确认所有工作进程都切换到了新文件。必要时按业务流程滚动重启，并在旧进程退出后重新检查。只有持有旧文件的引用全部消失，重启才可能解决这类问题。
5. **核对存储后端。** PVC 是 Kubernetes 的存储申请，实际回收行为取决于挂载的文件系统和后端。对于分布式存储，还要核对回收站、快照、异步清理以及容量指标的统计口径。`lsof +L1` 只能回答其中一类问题。

下次再遇到日志轮转后空间不降，可以先问三个具体问题。**目录里的名字指向哪个 inode？服务的 FD 指向哪个打开文件对象？这个 FD 还传给了哪些进程？** 确认这三件事，就能解释为什么新文件是空的、旧文件已经消失，工作进程却依然写得进去。

## 参考资料

- [open(2)](https://man7.org/linux/man-pages/man2/open.2.html)、[rename(2)](https://man7.org/linux/man-pages/man2/rename.2.html)、[unlink(2)](https://man7.org/linux/man-pages/man2/unlink.2.html) 和 [close(2)](https://man7.org/linux/man-pages/man2/close.2.html) 说明文件名与打开引用的生命周期。
- [proc_pid_fd(5)](https://man7.org/linux/man-pages/man5/proc_pid_fd.5.html) 和 [lsof(8)](https://man7.org/linux/man-pages/man8/lsof.8.html) 说明如何从进程查到文件，可在后者搜索 `+L1`。
- [fork(2)](https://man7.org/linux/man-pages/man2/fork.2.html)、[stdio(3)](https://man7.org/linux/man-pages/man3/stdio.3.html) 和 [Linux 内核的内存承诺检查](https://docs.kernel.org/mm/overcommit-accounting.html) 分别介绍进程继承、标准流缓冲与内存检查。
- [execve(2)](https://man7.org/linux/man-pages/man2/execve.2.html)、[_exit(2)](https://man7.org/linux/man-pages/man2/_exit.2.html) 和 [wait(2)](https://man7.org/linux/man-pages/man2/wait.2.html) 说明程序替换、退出及回收。
- [Python 文档中的文件描述符继承](https://docs.python.org/3/library/os.html#inheritance-of-file-descriptors) 解释了 `os.fork()` 与执行新程序时的区别。
