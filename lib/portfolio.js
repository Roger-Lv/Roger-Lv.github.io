'use strict'

const { escapeHTML } = require('hexo-util')

// Each editorial title links to the original article, including its historical slug.
const shelves = [
  { id: 'experiments', name: '实验验证', note: '先猜实验结果，再对照记录。', items: [
    ['2026/12/06/2026-12-06-hdf5-chunk-read-amplification', '一行 4 KiB 数据，要解压多少？', '固定一张特征表，只换 HDF5 的分块方向。按行和按列各读一次，两种布局的优劣就翻转了。'],
    ['2026/12/04/2026-12-04-pytorch-dcp-checkpoint-commit', '旧 Checkpoint 为什么读出了新权重？', '让两个进程向旧目录写新分片，在提交前中断，观察读取端究竟恢复了哪一步。'],
    ['2026/12/07/2026-12-07-dlrover-elastic-training-recovery', '第 108 步退出，训练从哪一步继续？', '让共享内存保留或丢失，再比较恢复后第一次参数更新，看看优化器动量去了哪里。']
  ]},
  { id: 'source', name: '源码拆解', note: '沿一次调用，找到真正做决定的那一层。', items: [
    ['2026/12/01/2026-12-01-nccl-work-ring-simple-ll-protocol', '一次 AllReduce 怎样走到 GPU 上？', '从 PyTorch 的 WorkNCCL 追到环上的每次收发，读懂 Simple 与 LL 如何确认数据已经就绪。'],
    ['2026/08/21/2026-08-21-agent-runtime-middleware', 'Agent 的中间件该挂在哪一层？', '顺着 HTTP 请求和工具调用各走一遍。同样是加日志，挂载位置决定了能看到哪段执行过程。'],
    ['2026/09/11/2026-09-11-RDMA全链路拆解从verbs到硬件再到训练平台落点', '从 ibv_reg_mr 追到网卡', '沿一次内存注册追踪用户态库、内核和网卡的分工，再回到训练平台看内存注册的代价。']
  ]},
  { id: 'systems', name: '系统教学', note: '用一个小例子读懂系统的取舍。', items: [
    ['2026/12/07/2026-12-07-gpu-warp-tile-cuda', '从 Warp 到 Tile，矩阵乘法怎样用好 GPU？', '从一组线程访问哪些地址开始，理解合并访存和分块复用怎样改变数据搬运。'],
    ['2026/12/05/2026-12-05-minimax-m4-msa2-mflashkv', '百万 token 里，下一步该读哪几块？', '把 MiniMax M4 的一次解码拆开算，看挑选历史块和提前从 SSD 取回这些块分别节省了什么。'],
    ['2026/12/04/2026-12-04-kubernetes-konnectivity', '提交训练任务和查看日志，分别走哪条路？', '跟着两次点击，区分平台 Agent 下发任务和 API Server 通过 Konnectivity 连接 kubelet。'],
    ['2026/12/04/2026-12-04-transactional-outbox', '数据库已提交，消息还能丢吗？', '从一次双写失败理解 Outbox，再追问发送端重试后，消费端怎样处理重复消息。']
  ]}
]
const work = [
  ['gpu-oversubscription', 'GPU 超卖与回收', '一张已经配给开发机的卡，能借给谁，又该在什么时候还？'],
  ['shadowpod', 'ShadowPod 与设备共享', '两份工作负载都要看见同一张卡，调度器的资源账该怎么记？'],
  ['gpu-process-attribution', '从 GPU 进程找到 Pod', '一块卡上出现了陌生的进程号，怎样查出它属于哪次作业？']
]
const intro = '我是 Roger Lyu，做 AI 基础设施与智能体系统。我写 GPU 怎样被分配、训练怎样恢复，以及 Agent 的一次调用怎样走完。'

function link (href, label) {
  return '<a href="' + escapeHTML(encodeURI(href)) + '">' + escapeHTML(label) + '</a>'
}
function workList () {
  return '<ul class="work-list">' + work.map(([slug, name, question]) =>
    '<li>' + link('/work/' + slug + '/', name) + '<p>' + escapeHTML(question) + '</p></li>').join('') + '</ul>'
}
function selectedList () {
  return '<div class="selected-shelves"><nav class="shelf-jump" aria-label="按阅读方式浏览">' +
    shelves.map(s => link('#' + s.id, s.name)).join('') + '</nav>' +
    shelves.map(s => '<section class="writing-shelf" id="' + s.id + '"><header><h2>' + s.name + '</h2><p>' + s.note +
      '</p></header><ol>' + s.items.map(([path, title, reason]) => '<li>' + link('/' + path + '/', title) +
        '<p>' + escapeHTML(reason) + '</p></li>').join('') + '</ol></section>').join('') + '</div>'
}
function enhance (html, cssUrl) {
  if (html.includes('id="portfolio-style"')) return html
  const canonical = html.match(/<link rel="canonical" href="([^"]+)"/)
  if (!canonical) return html
  const path = new URL(canonical[1]).pathname.replace(/(?:^\/|index\.html$|\/$)/g, '').replace(/\/$/, '')
  const shelf = shelves.find(s => s.items.some(([post]) => encodeURI(post) === path))
  if (path === '' && html.includes('id="research-areas"')) {
    html = html.replace(/(<meta (?:name="description"|property="og:description") content=")[^"]*(")/g, '$1' + intro + '$2')
      .replace('<div id="site-info">', '<div id="site-info"><a class="cover-author" href="/about/">Roger Lyu <span>AI Systems Engineering</span></a>')
      .replace(/(<span id="subtitle">)[^<]*(<\/span>)/, '$1我做 AI 基础设施与智能体系统，关心一块 GPU 分给了谁，一次训练中断后还能从哪步继续。$2')
      .replace(/<div class="masthead-actions"><a id="scroll-down"[^>]*>[\s\S]*?<\/a>(?:<div id="site_social_icons">(?:<a\b[^>]*>[\s\S]*?<\/a>)*<\/div>)?<\/div>/,
        '<nav class="portfolio-entries" aria-label="阅读入口">' + link('/selected/', '精选十篇') + link('/work/', '工程案例') + link('#latest-writing', '最新文章 ↓') + '</nav>')
      .replace(/(<div class="recent-posts nc" id="recent-posts">)(<div class="index-heading">)/,
        '$1<section class="home-work" aria-labelledby="home-work-heading"><div class="index-heading"><h2 id="home-work-heading">工程案例</h2>' +
        link('/work/', '查看全部 →') + '</div>' + workList() + '</section>$2')
      .replace('<h2>Latest articles</h2>', '<h2 id="latest-writing" tabindex="-1">Latest articles</h2>')
  } else if (path === 'about') {
    html = html.replace(/<p class="profile-focus">[^<]*<\/p>/, '<p class="profile-focus">我做 AI 基础设施与智能体系统。排查训练故障时，我习惯先找出哪一步还能重现，再沿着进程、设备和调度记录去解释原因。</p>')
      .replace(/(<a class="profile-contact"[^>]*>LinkedIn<\/a>)/, '<nav class="author-links" aria-label="作者与作品">' +
        link('/work/', '工程案例') + link('/selected/', '精选文章') + '$1</nav>')
  } else if (shelf) {
    html = html.replace('<div class="meta-firstline">', '<div class="portfolio-byline">' + link('/about/', 'Roger Lyu') + '<span aria-hidden="true"> / </span>' +
      link('/selected/#' + shelf.id, shelf.name) + '</div><div class="meta-firstline">')
  } else if (path !== 'work' && path !== 'selected' && !work.some(([slug]) => path === 'work/' + slug)) {
    return html
  }
  return html.replace('</head>', '<link id="portfolio-style" rel="stylesheet" href="' + cssUrl + '"></head>')
}
module.exports = { enhance, selectedList, workList }
