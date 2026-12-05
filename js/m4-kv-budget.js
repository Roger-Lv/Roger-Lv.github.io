class M4KVReadBudget extends HTMLElement {
  connectedCallback() {
    if (this.querySelector('input')) return

    const label = document.createElement('label')
    label.textContent = '在 HBM 中缺少的块数（0 到 128）'
    const slider = document.createElement('input')
    slider.type = 'range'
    slider.min = '0'
    slider.max = '128'
    slider.value = '4'
    slider.style.cssText = 'display:block;width:100%;margin:0.65em 0;accent-color:var(--theme-color,currentColor)'
    label.append(slider)

    const result = document.createElement('output')
    const update = () => {
      const missing = Number(slider.value)
      slider.setAttribute('aria-valuetext', missing + ' 块未命中')
      result.textContent = '选中 128 块，HBM 命中 ' + (128 - missing) +
        ' 块，缺 ' + missing + ' 块。SSD 本层需补读 ' + missing + ' × 4 KiB = ' +
        (missing * 4) + ' KiB。'
    }
    slider.addEventListener('input', update)
    this.style.cssText = 'display:block;padding:0.9em 1.1em;margin:1em 0;border-inline-start:2px solid currentColor'
    this.replaceChildren(label, result)
    update()
  }
}
if (!customElements.get('m4-kv-read-budget')) customElements.define('m4-kv-read-budget', M4KVReadBudget)
