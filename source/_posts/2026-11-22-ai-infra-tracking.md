---
title: "AI Infra 技术追踪｜2026-11-22"
date: 2026-11-22 09:00:00
tags: [AI Infra, 技术追踪]
categories: AI Infra
description: "2026-11-22 的 AI Infra 技术追踪与验证建议。"
top_img: /img/default_top_img.jpg
toc: true
toc_number: false
mathjax: false
---

**一句话结论：** Kueue 改掉了 DRA 准入预检中一种“有卡却判缺卡”的误拒；SGLang 修复了一种 P/D 请求挂起但健康检查仍为 200 的组合故障。TorchTitan 的 SGLang rollout 则用 64-token 状态快照换取前缀复用，是否合算取决于并发和显存预算。

扫描窗口：2026-11-21 00:38 UTC 至本次 2026-11-22 检查。以下三项均为 11 月 21 日合并到上游主线的变更，不当作稳定版上线公告。未运行集群或 GPU 实验。

## 1. Kueue：DRA 设备预检支持有限回溯，避免选择顺序造成假缺口

**之前难在哪里。** 一个 ResourceClaim 里有多个设备请求时，旧 CEL 预检按顺序取第一个可用设备，后面的请求失败后不会回头。假设同一节点上有 A、B 两张设备，宽松请求可用 A/B，严格请求只能用 A：

```text
旧预检：宽松 → A；严格 → 无设备 → 报不足
新预检：宽松 → A；严格失败 → 撤销试选 A
        宽松 → B；严格 → A → 预检找到完整候选解
```

**变化与代价。** [#19172](https://github.com/kubernetes-sigs/kueue/pull/19172) 于 11 月 21 日 20:34 UTC 合并到 main。保留初轮贪心路径；遇到短缺再搜索其他设备组合，避免同一候选解重复选用设备，并在候选数量不足时剪枝。追加搜索上限为 100 万次设备访问，不含首次贪心；碰到上限就不再用这项预检查阻塞，而不是宣告已经拿到设备。搜索里的 CEL 求值错误可保留短缺和重试。真实短缺仍由原有机制处理。覆盖范围是该检查原先纳入的 CEL 请求，例如带 CEL 的 Exactly，以及各分支均带 CEL 的 FirstAvailable；不混同于对整个 claim 的完整求解。

**和调度的边界。** Kueue 的检查能看跨节点公布的 ResourceSlice，不意味着这些设备能被同一个 Pod 同时使用；它不替 kube-scheduler 选节点，也不写最终设备分配。设备预检查放行、Workload 额度保留/准入、ResourceClaim 实际分配、Pod 绑定是四个不同的观测点。此项与上一期 MultiKueue 移除 worker 的修复不重复；也不是 Kubernetes 的 DRA 抢占。

**证据。** 上游作者报告 23 个新增单测场景中，15 个在旧主线上失败；还有 3 个用于检验旧/新差异的集成场景，涵盖预算用尽仍可走额度保留等行为。不是生产吞吐或排队延迟数据。核对时 [v0.20 回移](https://github.com/kubernetes-sigs/kueue/pull/19281) 和 [v0.19 回移](https://github.com/kubernetes-sigs/kueue/pull/19282) 仍是 PR，不能把上一期的稳定补丁当作已含此修复。

**怎么验。** 用固定 ResourceSlice 和双请求做三个对照：同节点 A/B 都有且可完整匹配；真实只剩 A；集群全局有 A/B 但分属不允许组合的节点。对照新旧镜像，分别查 Workload 条件、claim 分配结果和实际节点。再用较大且高度重叠的选择条件观察控制器 CPU、准入延迟和搜索上限日志，不外推单测耗时。对仍用传统 GPU 扩展资源而没有走 Kueue DRA 的池，不需要为这个修复切换架构。

## 2. SGLang：Mooncake 的 KV 传输要按接收端布局切分

**故障。** 在 Mooncake prefill/decode 分离中，叠加 HiSparse、推测解码和多级 PP prefill 时，除最后一级外，prefill stage 没有 draft runner，本地的 draft-entry 数等于 0。旧发送端却用这个本地值推断接收端注册指针中 host-backed 与 device-only draft KV 的分界，首个请求即可触发异常；作者报告此时请求可挂起，而 /health 仍返回 200。

**变化。** [SGLang #47840](https://github.com/sgl-project/sglang/pull/47840) 于 11 月 21 日 01:40 UTC 合入主分支。Mooncake 的注册消息追加接收端 draft-entry 数，发送端优先用这个值确定目标段；旧接收端不带字段则回退原逻辑。因此“消息还能解析”不等于“新旧实例混跑时这个故障已修复”。

**证据与边界。** 上游单测覆盖注册字段往返、非末级 stage 按目标布局传输和旧 peer 的回退。作者在基于 v0.5.22 且应用同补丁的构建上，用 GLM-5.3 FP8、H100、两级 prefill PP、HiSparse 和 EAGLE，报告旧路径首请求挂起、补丁后 128K needle 检索 5/5 通过。这不是最终合并版本的独立复现，不是吞吐、尾延迟或可用性基准；报告中的物理卡数与列出的并行拓扑口径不够清楚，不据此推断最小部署规模。

**怎么验。** 只有用到这个组合才值得优先做回归。测试用例保留 prefill PP=2、实际 Mooncake KV 路径、HiSparse 和 decode 端推测解码；用通过真实 P/D 路径的合成请求，而不是仅看探活。对照两端均升级、decode 仍旧以及 PP=1，记录请求是否结束、各 stage 传输错误和超时、生成质量及 TTFT。先在隔离环境验证，别把兼容旧注册帧当成滚动升级已验证。

## 3. TorchTitan：SGLang rollout 改成保存可复用的 GDN/KDA 前缀状态

**变化。** [TorchTitan #6172](https://github.com/pytorch/torchtitan/pull/6172) 于 11 月 21 日 07:53 UTC 合入 main。旧 no_buffer 路径关闭 overlap scheduling，重复 prompt 在作者测试的路径里不能复用先前状态。新 extra_buffer 路径让 Attention Gym 把 64-token 对齐位置的递归状态写进专用 slot，后续组内样本可从该位置重放尾部；同时重新开启引擎的 overlap scheduling。比如 150-token 的重复 prompt 可从 128 恢复，只补 22 token。这里的状态快照是推理前缀用的，不是可跨故障恢复的训练 checkpoint。

**量化与代价。** 作者用 1×GB300、TP=1、Qwen3.5-9B/0.8B、1,000 输入 / 512 输出、六次中位数，测量所有请求完成时间。GRPO 32 prompts × 8 samples：9B 15.22→11.50 s（1.32×）；0.8B 9.91→7.89 s（1.25×）。9B 的 128 条不重复 prompt 也从 9.27→8.22 s，这组和 GRPO 结果可帮助区分 overlap 与前缀复用，但不是独立开关的消融。每个运行请求需要 5 个状态槽而不是 3 个，作者给出的 9B 默认配置并发上限示例从 512 降到 428。没有整轮 GRPO、KDA 性能或生产吞吐结论。

**工程判断。** 有多样本共用长 prompt 的 rollout 最值得先测。固定模型和 GPU 预算，分别压独立 prompt、分组重复 prompt，记录 prefill 重算、批完成时间、最高并发、峰值显存和整轮 rollout→训练周转，检查 trainer/rollout logprob 一致性。固定 TorchTitan、SGLang、Attention Gym 的实际组合。另一个独立合并的[统一显存池改动 #6261](https://github.com/pytorch/torchtitan/pull/6261)在长/短 prompt 上分别约快 6% / 慢 6%（对默认静态切分）；不要与上面 1.32× 相乘或假定两组实验用了相同缓存布局。
