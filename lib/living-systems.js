'use strict'

// Each column is an event, each named lane a participant. An event may update
// multiple lanes at the same instant. Omitted lanes keep their previous state.
function pod (remaining) {
  const budget = 30 - 8 - 2
  const drained = remaining <= budget
  return [
    ['0 s', { Pod: '终止中', HTTP: '请求在途', 订单: '已提交' }, '订单 42 已落库。此刻删除 Pod，30 秒宽限期开始计时。控制面更新服务端点，节点上的 kubelet 同时开始终止这个 Pod。'],
    ['8 s', { Pod: '收到 TERM', HTTP: '停止监听' }, 'preStop 用去 8 秒。假设进程收到 TERM 后调用 Shutdown，主程序等待排空，并预留 2 秒收尾。'],
    ['8 s', { HTTP: '等待回包' }, '剩余排空预算为 30 − 8 − 2 = ' + budget + ' 秒。此时请求还需 ' + remaining + ' 秒，已有连接仍由旧实例处理。'],
    [drained ? (8 + remaining) + ' s' : '28 s', { HTTP: drained ? '201 已送达' : '等待超时' },
      drained ? '处理函数在排空期限内完成，客户端拿到 201 和订单号。' : 'Shutdown 的等待到期。此刻旧连接还可能继续工作，接下来的处理取决于应用。'],
    [drained ? (10 + remaining) + ' s' : '30 s', { Pod: '已退出', HTTP: drained ? '正常关闭' : '连接中断', 订单: '仍存在' },
      drained ? '主程序完成收尾后退出。' : '本例在超时后显式调用 Close，再收尾退出。客户端没有收到确认，可用原请求标识查回订单 42。']
  ]
}
function juice (hit) {
  const events = [
    ['read', { 应用: '4 KiB', 内核: 'VFS' }, '假设文件已打开，用户态没有缓冲。应用从 100 MiB 偏移读取 4 KiB，系统调用进入 Linux VFS。'],
    ['查页', { 内核: hit === 'page' ? '页命中' : '页未命中' }, hit === 'page' ? '内核页缓存已有目标字节，本次读取无需向用户态发出 FUSE READ。' : '采用普通缓存读，目标页缺失。内核需要向文件系统取数据。']
  ]
  if (hit !== 'page') {
    events.push(['FUSE', { 内核: 'READ', Client: '接收请求' }, '内核 FUSE 驱动发出 READ，JuiceFS Client 从 /dev/fuse 接收它。假设客户端读缓冲也未命中。'])
    events.push(['定位', { Client: '定位 Block' }, '客户端依据 Chunk 的有效 Slice 布局定位数据块。此处假设布局已缓存，读取范围落在一个块内。'])
    if (hit === 'block') events.push(['本地', { Client: '块命中' }, '本地块缓存已有数据，无需向对象存储发 GET。'])
    else events.push(['GET', { Client: '块未命中', 对象存储: '返回数据' }, '本地块缓存未命中，Client 发起对象读取。后端实际传输量可能大于 4 KiB。'])
    events.push(['响应', { Client: '回复内核', 内核: '填充页' }, 'Client 通过 FUSE 回复数据，内核完成所需页面的填充。'])
  }
  events.push(['返回', { 应用: '收到 4 KiB' }, '应用收到相同的 4 KiB。切换命中层，比较 FUSE 往返和对象读取是否发生。'])
  return events
}
function relay (order) {
  const listenFirst = order === 'listen'
  return [
    ['T₀', { Relay: '已重连', 支付: '待提交', Outbox: '空' }, '旧会话已断开。新会话还没有订阅，订单 701 的支付事务尚未提交。'],
    ['T₁', { Relay: listenFirst ? '监听生效' : '扫描为空' }, listenFirst ? '执行 LISTEN 并提交。后续提交的通知可以送到这个会话。' : '先扫描待发表，此时查询快照中没有订单 701。'],
    ['T₂', { 支付: '写入并通知', Outbox: '尚不可见' }, '支付事务更新订单、插入待发事件并执行 NOTIFY。事务尚未提交，其他会话仍看不到记录。'],
    ['T₃', { 支付: '提交', Outbox: '701 可见', Relay: listenFirst ? '收到唤醒' : '错过唤醒' }, listenFirst ? '支付提交使记录可见，已监听的空闲连接收到通知。' : '记录已经持久化，但提交时没有监听者。通知不会为稍后重连的会话保留。'],
    ['T₄', { Relay: listenFirst ? '扫描到 701' : '才开始监听' }, listenFirst ? '新事务扫描也发现 701。将通知当作重新扫描的提示，以待发表状态判定工作，避免重复投递。' : '此刻才提交 LISTEN。若只等新通知，701 可能一直积压，补一次扫描即可发现。']
  ]
}
function gpu (placement) {
  const split = placement === 'split'
  const ring = split ? ['A', 'A', 'B', 'B'] : ['A', 'A', 'A', 'A']
  const crossings = ring.filter((node, i) => node !== ring[(i + 1) % ring.length]).length
  return [
    ['排队', { 调度器: '申请 4 卡', 节点A: '4 卡空闲', 节点B: '4 卡空闲' }, '作业有四个单卡进程。假设两台机器各有四张空闲卡，并且都能满足资源约束。'],
    ['放置', { 调度器: '分配完成', 节点A: split ? 'Rank 0、1' : 'Rank 0–3', 节点B: split ? 'Rank 2、3' : '未分配' }, '只改变放置位置。固定逻辑环顺序为 0 → 1 → 2 → 3 → 0，实际通信库可按拓扑重排。'],
    ['建环', { 通信: crossings + ' 条跨机边' }, '环上四条有向边中，' + crossings + ' 条跨机。' + (split ? '分别是 1 → 2 和 3 → 0。' : '所有交换都留在节点 A 内。')],
    ['归约', { 通信: '3 轮归约' }, '每卡把 16 MiB 向量切成四块。ReduceScatter 每轮每条边传 4 MiB，三轮后每卡持有一块归约结果。'],
    ['聚合', { 通信: '3 轮收集' }, 'AllGather 再交换三轮，四张卡各自得到全量结果。六轮跨机发送量合计 ' + crossings + ' × 6 × 4 = ' + crossings * 24 + ' MiB，忽略协议和控制开销。']
  ]
}
function research (parallelism) {
  const parallel = parallelism === 2
  const events = [
    ['拆解', { 主代理: '拆成两问' }, '要判断一项优化是否有效，需要分别查清实现条件和测试结果。假设两个检索任务分别需要 3 和 5 个时间单位。'],
    ['t = 0', { 文档: '检索规范', 实验: parallel ? '检索报告' : '排队' }, parallel ? '两个执行槽同时可用，两个子代理并行调用检索工具。' : '只有一个执行槽，第二个任务排队。'],
    ['t = 3', { 文档: '提交证据', 实验: parallel ? '仍在检索' : '开始检索', 主代理: '等待报告' }, '只有实现条件还不能下结论。主代理等待另一份证据。'],
    [parallel ? 't = 5' : 't = 8', { 实验: '提交证据', 主代理: '比对条件' }, parallel ? '两项检索用时 max(3, 5) = 5。检查报告时发现缺少批大小。' : '两项检索串行用时 3 + 5 = 8。检查报告时发现缺少批大小。'],
    ['补查', { 实验: '回查原表', 主代理: '退回一项' }, '只把待核实的参数退回给实验子代理，保留已完成的文档证据。'],
    ['汇总', { 主代理: '附来源汇总', 实验: '补全参数' }, '核对批大小和环境后汇总。时间只比较前两项检索，未计入编排、补查和生成成本。']
  ]
  return events
}
function opd (teacher) {
  const student = .4
  const gap = Math.log(teacher / student)
  const advantage = Math.min(1, Math.max(-1, gap))
  const delta = .2 * advantage * (1 - student)
  const next = 1 / (1 + Math.exp(-(Math.log(student / (1 - student)) + delta)))
  return [
    ['采样', { Student: 'p = 0.40', 轨迹: '采到 A' }, '二选一示例。固定一次 Student 自采样的结果 A，保存生成时的概率 0.40，只更新 A 的 logit，另一项固定。'],
    ['评分', { Teacher: 'p = ' + teacher.toFixed(2), 轨迹: '同一前缀' }, 'Teacher 在相同前缀下为 A 打分。改变 Teacher 对 A 的概率，生成轨迹保持一致。'],
    ['差值', { 训练器: gap.toFixed(3) }, '取自然对数差 log p_teacher(A) − log p_rollout(A) = ' + gap.toFixed(3) + '。'],
    ['截断', { 训练器: 'Aₜ = ' + advantage.toFixed(3) }, '把差值截断到 [−1, 1]，并停止该权重的梯度。只观察更新前概率比为 1 的第一步。'],
    ['更新', { Student: 'p = ' + next.toFixed(3), 训练器: '完成一步' }, '对 Aₜ log p(A) 做梯度上升。学习率 0.2，logit 增量为 0.2 × Aₜ × (1 − 0.4) = ' + delta.toFixed(3) + '。重新归一化后 p(A) = ' + next.toFixed(3) + '。']
  ]
}

module.exports = {
  pod: { title: 'Pod 终止时，订单 42 还能回包吗？', label: 'TERM 后请求还需', scenarios: { '12 秒': 12, '24 秒': 24 }, run: pod },
  juice: { title: '同一次读取，会走到哪一层？', label: '命中位置', scenarios: { '全部未命中': 'miss', '本地块缓存': 'block', '内核页缓存': 'page' }, run: juice },
  relay: { title: '订单 701 在重连窗口内提交', label: '启动顺序', scenarios: { '先扫描，再监听': 'scan', '先监听，再扫描': 'listen' }, run: relay },
  gpu: { title: '四卡 Ring AllReduce 的跨机流量', label: '进程放置', scenarios: { '单机四卡': 'local', '两机各两卡': 'split' }, run: gpu },
  research: { title: 'Deep Research 的两条证据链', label: '并发上限', scenarios: { '2 个子代理': 2, '1 个子代理': 1 }, run: research },
  opd: { title: '同一个采样 Token 的更新方向', label: 'Teacher 对 A 的概率', scenarios: { '0.80': .8, '0.40': .4, '0.10': .1 }, run: opd }
}
