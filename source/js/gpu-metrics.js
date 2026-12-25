(() => {
  if (customElements.get('gpu-metrics')) return
  const css = new URL('../css/posts/gpu-metrics.css', document.currentScript.src)
  const number = n => n.toLocaleString('en-US', { maximumFractionDigits: 2 })
  const percent = (v, digits) => (100 * v).toFixed(digits) + '%'
  const model = 7e9
  const weights = model * 2
  const kvBytes = 2 * 32 * 8 * 128 * 2
  const peak = 3.35e12
  const preset = (label, ...values) => ({ label, values })

  // Each experiment describes its own inputs, presets and redraw function.
  const experiments = {
    'decode-mbu': {
      id: '01', title: '一次解码，读了多少数据？',
      scope: '单卡 H100 SXM　/　7B · BF16',
      presets: [
        preset('1 条 · 4K · 10 ms', 1, 4096, 10),
        preset('8 条 · 4K · 10 ms', 8, 4096, 10),
        preset('8 条 · 4K · 20 ms', 8, 4096, 20),
        preset('8 条 · 32K · 25 ms', 8, 32768, 25)
      ],
      initial: 1,
      inputs: [
        ['每步请求数', 1, 32, 1, '条'],
        ['每条历史长度', 0, 65536, 128, 'tokens'],
        ['每步耗时', 1, 100, 0.5, 'ms']
      ],
      plot: `<div class="pair"><span>权重 <b>14 GB</b></span><span>KV <b id="kv"></b></span></div>
        <div class="track traffic"><div class="fill" id="weight"></div></div>
        <div class="pair subtle"><span>每步读取量</span><b id="bytes"></b></div>
        <div class="readings">
          <div>MBU<b id="mbu"></b></div>
          <div>整批吞吐 · tokens/s<b id="rate"></b></div>
        </div>`,
      draw ([batch, context, ms], _, get) {
        const kv = batch * context * kvBytes
        const total = weights + kv
        const perSecond = total * 1000 / ms
        const mbu = perSecond / peak
        get('kv').textContent = (kv / 1e9).toFixed(3) + ' GB'
        get('weight').style.width = percent(weights / total, 4)
        get('bytes').textContent = (total / 1e9).toFixed(3) + ' GB'
        get('mbu').textContent = percent(mbu, 1)
        get('rate').textContent = number(batch * 1000 / ms)
        get('note').classList.toggle('warning', mbu > 1)
        get('note').textContent = mbu > 1
          ? `估算需要 ${(perSecond / 1e12).toFixed(3)} TB/s，超过 3.35 TB/s 峰值。按本文读取假设，单步至少要 ${(total / peak * 1000).toFixed(2)} ms。`
          : `每步读取一遍权重。按当前耗时，估算带宽为 ${(perSecond / 1e12).toFixed(3)} TB/s，约占 3.35 TB/s 峰值的 ${percent(mbu, 1)}。`
      }
    },
    'sm-activity-lab': {
      id: '02', title: '同样是 25%，忙在什么时候？',
      scope: '8 个 SM　/　16 个等长时间片',
      presets: [preset('少量线程块', 16), preset('间歇提交', 16), preset('全程铺满', 16)],
      detail: '<div class="pair subtle"><span>活跃格内的 Warp 占用率</span><b id="occupied"></b></div>' +
        '<div id="slots" aria-hidden="true">' + '<i></i>'.repeat(64) + '</div>',
      inputs: [['每个活跃 SM 的驻留量', 1, 64, 1, 'Warps']],
      plot: `<div class="matrix" role="img" id="matrix">
          ${Array.from({ length: 8 }, (_, i) => '<span>SM ' + i + '</span>' + '<i></i>'.repeat(16)).join('')}
        </div>
        <div class="pair subtle"><span class="legend">有 Warp 驻留</span><span>时间 →</span></div>
        <div class="readings">
          <div>GPU Util<b id="util"></b></div>
          <div>SM Active<b id="active"></b></div>
        </div>`,
      draw ([warps], index, get) {
        const sm = index === 0 ? 2 : 8
        const ticks = index === 1 ? 4 : 16
        get('occupied').textContent = number(warps / 64 * 100) + '%'
        get('slots').querySelectorAll('i').forEach((cell, i) => cell.classList.toggle('used', i < warps))
        const matrix = get('matrix')
        matrix.querySelectorAll('i').forEach((cell, i) => {
          cell.classList.toggle('busy', Math.floor(i / 16) < sm && i % 16 < ticks)
        })
        matrix.setAttribute('aria-label', `前 ${sm} 个 SM 在前 ${ticks} 个时间片有 Warp 驻留，共 ${sm * ticks} 个活跃格。`)
        get('util').textContent = percent(ticks / 16, 0)
        get('active').textContent = percent(sm * ticks / 128, 0)
        get('note').textContent = `共 ${sm * ticks} / 128 个活跃格。每个活跃格的 Warp 槽位占用率为 ${warps} / 64 = ${number(warps / 64 * 100)}%。改变驻留量不会改变示意图里的活跃时间。`
      }
    },
    'mfu-tfu-lab': {
      id: '03', title: '重计算后，有效吞吐变了多少？',
      scope: '8 × H100 SXM　/　7B · 训练',
      presets: [preset('8 卡训练', 80000, 50, 1650), preset('8 卡训练＋重计算', 60000, 50, 1650)],
      inputs: [
        ['全局有效吞吐', 0, 160000, 1000, 'tokens/s'],
        ['Tensor Active', 0, 100, 1, '%'],
        ['SM 实际频率', 300, 2100, 10, 'MHz']
      ],
      plot: `<div class="pair"><span>MFU · 模型有效计算</span><b id="mfu"></b></div>
        <div class="track"><div class="fill" id="model"></div></div>
        <div class="pair"><span>TFU · 张量计算估算</span><b id="tfu"></b></div>
        <div class="track"><div class="fill striped" id="tensor"></div></div>
        <div class="pair subtle scale"><span>0%</span><span>50%</span><span>100%</span></div>`,
      draw ([throughput, activity, mhz], _, get) {
        const work = model * 6 * throughput / 1e12
        const mfu = work / (8 * 989.4)
        const clock = Math.min(1, mhz / 1830)
        const tfu = activity / 100 * clock
        get('mfu').textContent = get('model').style.width = percent(mfu, 2)
        get('tfu').textContent = get('tensor').style.width = percent(tfu, 2)
        get('note').textContent = `有效算力 ${number(work)} TFLOP/s，8 卡合计峰值 7,915.2 TFLOP/s。TFU 按 1,830 MHz 校正，当前频率系数为 ${clock.toFixed(3)}。三个输入可独立调节。`
      }
    }
  }

  customElements.define('gpu-metrics', class extends HTMLElement {
    connectedCallback () {
      const lab = experiments[this.id]
      if (!lab || this.shadowRoot) return
      const root = this.attachShadow({ mode: 'open' })
      root.innerHTML = `<link rel="stylesheet" href="${css}">
        <section aria-label="${lab.title}">
          <header><div class="eyebrow">交互推演　/　${lab.id}</div>
            <button type="button" id="reset">重置 ↺</button></header>
          <div class="heading">${lab.title}</div><div class="subtle">${lab.scope}</div>
          <div class="choices" role="group" aria-label="示例场景">
            ${lab.presets.map(item => `<button type="button">${item.label}</button>`).join('')}
          </div>
          <div class="body">
            <div class="inputs">
              ${lab.inputs.map(([name, min, max, step], i) => `<label for="control-${i}">${name}
                  <span id="value-${i}"></span></label>
                  <input id="control-${i}" type="range" min="${min}" max="${max}" step="${step}">`).join('')}
              ${lab.detail || ''}
            </div>
            <div class="plot" aria-live="polite">${lab.plot}</div>
          </div>
          <div id="note" class="subtle" role="status"></div>
        </section>`
      const get = id => root.getElementById(id)
      const controls = Array.from(root.querySelectorAll('input'))
      const buttons = root.querySelectorAll('.choices button')
      const smLab = this.id === 'sm-activity-lab'
      let current = lab.initial || 0
      const draw = () => {
        const values = controls.map((input, i) => {
          const value = input.valueAsNumber
          const text = number(value) + ' ' + lab.inputs[i][4]
          get('value-' + i).textContent = text
          input.setAttribute('aria-valuetext', text)
          return value
        })
        buttons.forEach((button, i) => {
          const active = smLab ? i === current : lab.presets[i].values.every((v, j) => v === values[j])
          button.setAttribute('aria-pressed', String(active))
        })
        lab.draw(values, current, get)
      }
      function select (index, reset = false) {
        current = index
        if (!smLab || reset) controls.forEach((input, i) => { input.value = lab.presets[index].values[i] })
        draw()
      }
      controls.forEach(input => input.addEventListener('input', draw))
      buttons.forEach((button, i) => button.addEventListener('click', () => select(i)))
      get('reset').addEventListener('click', () => select(lab.initial || 0, true))
      select(current, true)
    }
  })
})()
