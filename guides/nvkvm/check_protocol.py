#!/usr/bin/env python3
"""离线读源码练习。只读三个文本文件，无需 GPU、第三方库或管理员权限。

用法：把本目录放到两个源码仓库旁边，运行 python3 check_protocol.py
也可以传入两个仓库所在的父目录作为第一个参数。
这里做静态文本比对，只支持本例中简单的整数结构，不解析整个 C 或 Rust 语言。
"""
import re
import struct
import sys
from pathlib import Path


def require(condition, hint):
    if not condition:
        raise ValueError(hint)


def capture(pattern, text):
    result = re.search(pattern, text, re.MULTILINE | re.DOTALL)
    require(result, f"没有匹配 {pattern}，请核对版本与源码格式")
    return result.group(1)


def constant(text, name):
    return int(capture(r"^[ \t]*#define[ \t]+" + name + r"[ \t]+(\d+)\b", text))


def enum_value(text, name):
    return int(capture(r"^[ \t]*" + name + r"\s*=\s*(\d+)\s*,", text))


def fields(text, name, rust=False):
    # 本例的 C 消息把 hdr 放在首字段。Rust 将它和其余字段分开解析。
    body = capture(r"\bstruct\s+" + name + r"\s*\{(.*?)\}", text)
    body = re.sub(r"/\*.*?\*/|//[^\n]*", "", body, flags=re.DOTALL)
    parts = []
    for line in body.splitlines():
        line = line.strip()
        if not line:
            continue
        if line == "struct nvgpu_msg_hdr hdr;":
            require(not parts, f"{name} 的 hdr 不在开头")
            parts.append(("hdr", 128))
            continue
        if rust:
            match = re.fullmatch(r"pub (\w+): [iu](32|64),", line)
        else:
            match = re.fullmatch(r"__le(32|64)\s+(\w+);", line)
        require(match, f"请手动检查 {name} 中的 {line}")
        key, width = match.groups() if rust else match.groups()[::-1]
        parts.append((key, int(width)))
    require(parts, f"没有解析到 {name} 的字段")
    return parts


def main(root):
    pv = (root / "nvkvm-pv/src/common/nvkvm_proto.h").read_text(encoding="utf8")
    c = (root / "virtio-nvgpu/driver/virtio_gpu_nv.c").read_text(encoding="utf8")
    rs = (root / "virtio-nvgpu/protocol/src/messages.rs").read_text(encoding="utf8")
    messages = ["Open", "Close", "Ioctl", "Mmap", "Munmap",
                "GetProcFiles", "GetSysFiles", "EventReady"]
    for name in messages:
        label = re.sub(r"(?<!^)(?=[A-Z])", "_", name).upper()
        require(constant(c, "NVGPU_MSG_" + label) == enum_value(rs, name), name + " 编号不符")
    print("virtio-nvgpu · C 与 Rust 的 8 个消息编号一致")
    pairs = [("msg_hdr", "MsgHeader"), ("open_req", "OpenReq"),
             ("ioctl_req", "IoctlReq"), ("ioctl_resp", "IoctlResp"),
             ("mmap_req", "MmapReq"), ("mmap_resp", "MmapResp"),
             ("munmap_req", "MunmapReq")]
    for c_name, rs_name in pairs:
        left = fields(c, "nvgpu_" + c_name)
        right = fields(rs, rs_name, rust=True)
        if rs_name != "MsgHeader":
            right.insert(0, ("hdr", 128))
        require(left == right, f"{rs_name} 有差异，C {left}，Rust {right}")
        print(f"  {rs_name:10}  字段名、顺序与位宽一致")
    require(constant(c, "NVGPU_DEV_CTL") ==
            int(capture(r"pub const DEV_CTL: u32 = (\d+);", rs)), "控制设备编号不符")
    pv_open = fields(pv, "nvkvm_hdr") + fields(pv, "nvkvm_req_open_nvidia_handle")
    vn_open = fields(c, "nvgpu_msg_hdr") + fields(c, "nvgpu_open_req")[1:]
    # 给可变字段填入示例值。这里没有执行系统调用或访问任何设备。
    examples = [
        ("nvkvm-pv", pv_open,
         dict(type=enum_value(pv, "NVKVM_REQ_OPEN_NVIDIA_HANDLE"), txn_id=42,
              dev_id=constant(pv, "NVKVM_DEV_CTL"), flags=2, session_id=7, reserved=0)),
        ("virtio-nvgpu", vn_open,
         dict(msg_type=constant(c, "NVGPU_MSG_OPEN"), handle=0, status=0,
              padding=0, device_type=constant(c, "NVGPU_DEV_CTL"), flags=2)),
    ]
    print("\n示例 · 打开 /dev/nvidiactl（假定 flags=2，仅演示字段排列）")
    for repo, layout, values in examples:
        require(len(layout) == 6 and all(bits == 32 for _, bits in layout)
                and set(values) == {key for key, _ in layout}, repo + " 的 OPEN 布局已变化")
        print(f"\n{repo}   {len(layout) * 4} 字节")
        for i, (key, _) in enumerate(layout):
            value = values[key]
            data = struct.pack("<I", value).hex(" ")
            print(f"  +{4*i:02}  {key:12} {value:3}    {data}")
    print("\n仅比较源码中的整数声明并演示小端编码，不验证编译后布局、驱动行为或硬件兼容性。")


if __name__ == "__main__":
    base = Path(sys.argv[1]) if len(sys.argv) > 1 else Path(__file__).resolve().parent.parent
    try:
        main(base)
    except (OSError, ValueError) as exc:
        sys.exit(f"检查未完成，{exc}")
