---
title: "为什么 python3 test.py 能跑，./test.py 却提示权限不足？"
date: 2026-12-22 10:25:00
categories: Linux
tags: [Linux, Python, Docker]
description: "同一份脚本改成 644、755 和 111，分别观察内核与 Python 的权限检查，再看 UID 1000 的 Node.js 进程如何加载 root 拥有的插件。"
cover: false
top_img: /img/default_top_img.jpg
toc: true
toc_number: false
verbatim_markdown: true
---
# 为什么 `python3 test.py` 能跑，`./test.py` 却提示权限不足？

DSH 在容器里以 UID 1000 运行，要用 Node.js 加载 ModSearch 插件。假设镜像里的插件目录长这样。

```text
drwxr-xr-x  root root  /opt/modsearch/
-rw-r--r--  root root  /opt/modsearch/index.js
```

`index.js` 属于 root，权限是 `644`，谁都没有执行权限。DSH 调用 `import()` 之前，需要先执行 `chmod +x index.js`，或者用 `chown` 把文件交给 UID 1000 吗？

**这两个操作都不需要。** 对于普通 JS 模块，Node.js 只需要能沿路径找到并读取入口文件和依赖。代码由 Node.js 执行，运行身份也跟着 Node.js 进程走。

为什么一份没有执行权限的代码还能运行？用两行 Python 就能复现这个看似矛盾的现象。

## 1. 同一个脚本，换个写法就报错

在允许执行程序的目录里，以普通用户打开一个终端。下面的文件由当前用户创建，方便我们反复调整权限。

```bash
mkdir script-demo
cd script-demo

cat > test.py <<'PY'
#!/usr/bin/env python3
print("Python 已读到脚本")
PY

chmod 644 test.py
ls -l test.py
```

此时文件的权限是 `-rw-r--r--`。所有者可以读写，同组用户和其他用户都只能读。三组权限里都没有 `x`。

```console
$ python3 test.py
Python 已读到脚本

$ ./test.py
bash: ./test.py: Permission denied
```

给脚本加上执行权限，再试一次。

```console
$ chmod 755 test.py
$ ./test.py
Python 已读到脚本
```

有意思的是，脚本第一行的 `#!` 从一开始就在那里。为什么第一次直接启动时，它没起作用？

## 2. 看看传给 `execve()` 的第一个参数

Linux 提供了一个系统调用 [`execve()`](https://man7.org/linux/man-pages/man2/execve.2.html)，用来让当前进程装入并运行另一个程序。它的第一个参数指明了内核要执行哪个文件。

假设 Shell 在 `PATH` 里找到的 Python 是 `/usr/bin/python3`。省略环境变量等细节，两条命令发出的执行请求可以简写成这样。

```text
# python3 test.py
execve("/usr/bin/python3", ["python3", "test.py"], ...)

# ./test.py
execve("./test.py", ["./test.py"], ...)
```

在第一条命令里，`test.py` 只是传给 Python 的一个参数。在第二条命令里，它成了内核要执行的文件。**同一个路径，出现在不同的位置，内核检查的权限也就不同。**

```mermaid
flowchart TD
    A["python3 test.py"] --> B["内核检查 python3 的执行权限"]
    C["./test.py"] --> D{"test.py 有执行权限吗？"}
    D -->|没有| E["拒绝执行，返回 EACCES"]
    D -->|有| F["内核按首行启动 /usr/bin/env"]
    F --> G["env 从 PATH 查找并启动 python3"]
    B -->|通过| H["Python 打开 test.py，内核检查读权限"]
    G --> H
    H -->|可读| I["Python 编译并执行代码"]
    H -->|不可读| J["Python 报告无法打开文件"]
```

### `python3 test.py` 先启动 Python

内核检查 `python3` 的执行权限。Python 启动后，才把命令行里的 `test.py` 当作源文件打开，读取内容，编译并执行。即使删掉第一行 shebang，`python3 test.py` 也照样能跑，因为你已经在命令行里选好了 Python。

从文件访问的角度看，这一步和 Python 调用 `open("test.py", "r")` 读取文本类似。内核检查的是当前进程能否读取文件。至于读出来的内容会被打印、解析成 JSON，还是当作 Python 代码执行，取决于读取它的程序。

### `./test.py` 先请求执行脚本

这次内核首先要判断能否执行 `./test.py`。如果缺少执行权限，请求在这里就会失败，Python 还没有启动。

执行检查通过后，脚本第一行的 `#!` 才派上用场。这一行通常叫作 **shebang**。

```python
#!/usr/bin/env python3
```

这里内核启动的是 `/usr/bin/env`，并把 `python3` 和脚本路径交给它。接下来由 `env` 在 `PATH` 里查找并启动 Python。整个过程可以近似理解为运行了 `/usr/bin/env python3 ./test.py`。

两条路径最终都要让 Python 读到源代码。这也意味着，**脚本有了执行权限，仍然可能跑不起来。**

## 3. 再做一次实验，只留执行权限

沿用刚才的文件，去掉读写权限，只保留执行权限。请用普通用户测试，root 的额外权限可能让你看不到预期的失败。

```bash
chmod 111 test.py
./test.py
```

这次依然可能看到 `Permission denied`，但仔细看是谁报的错。典型输出如下，实际路径因环境而异。

```text
python3: can't open file '/home/demo/script-demo/./test.py': [Errno 13] Permission denied
```

**Python 已经启动了。** 内核允许执行脚本，随后 Python 试图打开源文件，读取请求被拒绝了。对比前一次的 `bash: ./test.py: Permission denied`，这两次失败发生在不同阶段。

同一份 Python 脚本，在三种权限下的表现如下。

| 脚本权限 | `python3 test.py` | `./test.py` |
| --- | --- | --- |
| `644`，可读、不可执行 | 成功 | 内核拒绝执行脚本 |
| `755`，可读、可执行 | 成功 | 成功 |
| `111`，可执行、不可读 | Python 无法读取脚本 | 通过执行检查，随后 Python 无法读取脚本 |

在装有 `strace` 的 Linux 环境里，还可以把文件恢复到 `644`，直接观察这两条路径。

```bash
chmod 644 test.py
strace -e trace=execve,openat python3 test.py 2>&1 | grep 'test.py'
strace -e trace=execve,openat ./test.py 2>&1 | grep 'test.py'
```

下面只保留关键调用作示意，省略了无关参数。路径、文件描述符和打开次数可能不同。

```text
# python3 test.py
execve("/usr/bin/python3", ["python3", "test.py"], ...) = 0
openat(AT_FDCWD, ".../test.py", O_RDONLY|O_CLOEXEC) = 3

# ./test.py
execve("./test.py", ["./test.py"], ...) = -1 EACCES (Permission denied)
```

第一组里，`openat()` 返回了一个文件描述符，说明 Python 成功打开了脚本。第二组里，失败的系统调用就是 `execve()`。

## 4. 回到 ModSearch，UID 1000 为什么能加载属于 root 的插件？

把 Python 换成 Node.js，判断方法仍然一样。下面只讨论磁盘上的普通源文件，假设解释器可以正常启动、路径可访问，直接启动的脚本带有有效的 shebang。

| 启动或加载方式 | 源文件需要 `r` | 源文件需要 `x` | 谁读取源文件 |
| --- | --- | --- | --- |
| `python3 test.py` | 需要 | 无需 | Python |
| `bash start.sh` | 需要 | 无需 | Bash |
| `node index.js` | 需要 | 无需 | Node.js |
| `await import("./index.js")` | 需要 | 无需 | 已运行的 Node.js 进程 |
| `./test.py` | 需要 | 需要 | shebang 指定的解释器或其启动的程序 |
| `./start.sh` | 需要 | 需要 | shebang 指定的 Shell |

回到容器，假设 DSH 的 Node.js 进程以 UID/GID `1000:1000` 运行，不属于 root 组，且只考虑普通 Linux 权限位。`644` 和 `755` 的三个数字依次代表所有者、所属组、其他用户的权限。对于下面这些 `root:root` 拥有的文件和目录，UID 1000 要看的是**最后一位**。

| 路径 | 属主和属组 | 模式 | UID 1000 可以做什么 |
| --- | --- | --- | --- |
| `/opt` | `root:root` | `755` | 列出目录、查找下一级路径 |
| `/opt/modsearch` | `root:root` | `755` | 找到入口文件和依赖，不能在这里新建文件 |
| `/opt/modsearch/index.js` | `root:root` | `644` | 读取源码，不能直接改写文件 |

这里有两种不同的身份。文件的 UID 表示谁拥有这个文件，进程的有效 UID（EUID）表示进程当前以谁的身份运行。可以让插件自己把它们打印出来。

### 用一个最小镜像验证

在一个空目录里新建 `index.js`，用它模拟插件入口。

```javascript
const { statSync } = require('node:fs');
console.log('owner uid =', statSync(__filename).uid);
console.log('process euid =', process.geteuid());
```

再在同一目录创建 `Dockerfile`。构建时让 root 持有代码，运行时用 UID 1000 的 Node.js 进程动态导入它。

```dockerfile
# syntax=docker/dockerfile:1
FROM node:24-bookworm-slim
WORKDIR /opt/modsearch
COPY --chown=0:0 --chmod=644 index.js ./index.js
USER 1000:1000
CMD ["node", "--input-type=module", "-e", "await import('./index.js')"]
```

```bash
docker build -t modsearch-permissions:demo .
docker run --rm modsearch-permissions:demo
```

预期输出如下。

```text
owner uid = 0
process euid = 1000
```

第一行来自文件元数据，第二行来自运行插件的进程。`import()` 让 Node.js 在当前进程中加载模块，文件属于 root 这件事不会赋予插件 root 权限。

这也解释了另一种常见现象。**插件可以顺利加载，第一次写缓存却失败了。** 读取 `index.js` 需要文件的读权限，而在旁边创建 `cache.json` 需要对父目录有写入和搜索权限。上表里的 `755` 只给 root 留了写权限。

如果插件支持配置缓存路径，可以把缓存放到单独的可写目录，例如 `/var/cache/modsearch`，并让运行用户拥有它。代码目录仍可由 root 管理。

## 5. 文件明明是 644，为什么还会报找不到模块？

排查这类问题时，很容易一直盯着 `ls -l index.js` 的结果。可要读到这个文件，进程得先走完它前面的整条路径。

目录上的 `r` 允许列出目录项名称，`x` 则允许按名称查找下一级目录或文件。把目录也批量设为 `644`，就会出现一种很迷惑的情况，文件名看得见，文件却打不开。

在 macOS 和 Node.js 24.22.3 上做了一次对照实验。只把测试目录的权限从 `755` 改成 `644`，里面的 `index.js` 保持原样，结果是这样的。

| 对同一路径执行的操作 | 目录为 `755` | 目录为 `644` |
| --- | --- | --- |
| `import()` 动态导入 | 成功 | `ERR_MODULE_NOT_FOUND` |
| `readFileSync()` 直接读取 | 成功 | `EACCES` |

具体报错会随平台和 Node.js 版本变化。如果你能确认文件存在，却看到“找不到模块”，可以先跳过模块解析，单独验证文件能否打开。

在与 DSH 相同的容器和用户身份下执行下面的命令。这里沿用示例路径，实际排查时换成报错中的路径。

```bash
id
namei -l /opt/modsearch/index.js
node -e "require('node:fs').readFileSync('/opt/modsearch/index.js'); console.log('读取成功')"
```

`namei -l` 会逐级显示路径上的权限、属主和属组。精简镜像里如果没有 `namei`，可以用 `ls -ld / /opt /opt/modsearch /opt/modsearch/index.js` 分别检查。

- **直接读取就失败**，先查每一级目录的 `x` 和目标文件的 `r`，再看容器挂载是否改变了实际路径和权限。
- **入口可读，导入仍失败**，看错误里指向哪个文件。入口依赖的另一个 JS 文件也可能缺少读取权限，或者导入路径本身写错了。
- **导入成功，运行中才失败**，看插件接下来做了什么。写缓存要检查目标目录，启动外部命令则要检查那个程序的执行权限。

## 6. 下次看到 Permission denied，先看失败的是哪一步

回到开头，如果 DSH 通过 `import()` 加载 ModSearch，给 `index.js` 增加执行位，对这次读取没有帮助。若将来把启动方式改成直接运行 `./index.js`，才需要为入口准备正确的 shebang 和执行权限。

判断一个文件需要什么权限，先把“运行代码”说得更具体一点。**哪个进程，以什么身份，对哪个路径，做了什么操作？** 一旦能回答这四点，通常就知道该检查哪个权限位了。

## 参考资料

- [Linux 手册 · execve(2) 的解释器脚本与错误码](https://man7.org/linux/man-pages/man2/execve.2.html)
- [Linux 手册 · open(2) 与 openat(2)](https://man7.org/linux/man-pages/man2/open.2.html)
- [Linux 手册 · 路径解析与目录搜索权限](https://man7.org/linux/man-pages/man7/path_resolution.7.html)
- [Linux 手册 · 用 namei 逐级检查路径](https://man7.org/linux/man-pages/man1/namei.1.html)
- [Python 文档 · 命令行如何处理脚本文件](https://docs.python.org/3/using/cmdline.html#interface-options)
- [Node.js 文档 · 动态导入](https://nodejs.org/api/esm.html#import-expressions) 与 [进程有效 UID](https://nodejs.org/api/process.html#processgeteuid)
- [Dockerfile 参考 · COPY 的权限和所有权设置](https://docs.docker.com/reference/dockerfile/#copy---chmod)
