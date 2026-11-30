// Apply all sends in a round from the same snapshot, so iteration order cannot
// forward a value that was only received during this round.
function frames(model) {
  const { initial, labels } = model.shards
  const rank = new Map(model.nodes.map(([id], index) => [id, index]))
  const routes = new Map(model.edges.map(([id, from, to]) => [id, [rank.get(from), rank.get(to)]]))
  let previous = initial
  return model.steps.map(step => {
    const cells = previous.map(row => row.slice())
    const wires = step.transfers.map(([edge, slot]) => {
      const [from, to] = routes.get(edge)
      const sent = previous[from][slot]
      cells[to][slot] = step.action === 'sum' ? previous[to][slot] + sent : sent
      return { edge, slot, to, caption: labels[slot] + ' · ' + sent }
    })
    previous = cells
    return { cells, wires }
  })
}

export function prepareShards(map, model, nodes, edges, svg) {
  const { labels, initial } = model.shards
  const sums = labels.map((_, slot) => initial.reduce((sum, row) => sum + row[slot], 0))
  const rounds = frames(model)
  map.setAttribute('viewBox', '0 0 430 286')
  map.classList.add('shard-map')
  const backdrop = svg('g', { class: 'shard-hosts' })
  for (const [x, name] of [[4, '主机 A'], [250, '主机 B']]) {
    backdrop.append(svg('rect', { x, y: 5, width: 176, height: 273, rx: 7 }),
      svg('text', { x: x + 88, y: 29 }, name))
  }
  map.insertBefore(backdrop, map.querySelector('.edges'))

  const tiles = model.nodes.map(([id]) => {
    const card = nodes.get(id).group
    const frame = card.querySelector('rect')
    for (const [key, value] of Object.entries({ x: -73, y: -33, width: 146, height: 66 })) {
      frame.setAttribute(key, value)
    }
    card.querySelector('.name').setAttribute('y', -13)
    card.querySelector('.value').setAttribute('display', 'none')
    return labels.map((letter, slot) => {
      const width = 136 / labels.length
      const x = -68 + (slot + 0.5) * width
      const tile = svg('g', { class: 'shard-tile s' + slot, transform: 'translate(' + x + ' 10)' })
      const number = svg('text', { y: 13, class: 'shard-number' })
      tile.append(svg('rect', { x: -width / 2 + 1, y: -13, width: width - 2, height: 32, rx: 2 }),
        svg('text', { class: 'shard-letter', y: -1 }, letter), number)
      card.append(tile)
      return { tile, number }
    })
  })

  const badges = new Map()
  for (const [id, edge] of edges) {
    const mid = edge.line.getPointAtLength(edge.length / 2)
    const start = edge.line.getPointAtLength(0)
    const upright = Math.abs(start.x - mid.x) < 1
    const x = mid.x + (upright ? 35 : 0)
    const y = mid.y - (upright ? 0 : 16)
    const badge = svg('g', { class: 'wire-badge', transform: 'translate(' + x + ' ' + y + ')' })
    const text = svg('text', { y: 4 })
    badge.append(svg('rect', { x: -25, y: -10, width: 50, height: 20, rx: 3 }), text)
    edge.group.append(badge)
    badges.set(id, { badge, text })
  }

  return {
    show(index) {
      const { cells, wires } = rounds[index]
      for (const [rank, row] of cells.entries()) {
        row.forEach((value, slot) => {
          const { tile, number } = tiles[rank][slot]
          number.textContent = value
          tile.classList.toggle('updated', wires.some(wire => wire.to === rank && wire.slot === slot))
          tile.classList.toggle('complete', value === sums[slot])
        })
      }
      for (const wire of wires) {
        const { badge, text } = badges.get(wire.edge)
        badge.setAttribute('class', 'wire-badge s' + wire.slot)
        text.textContent = wire.caption
        // Bring the sending direction to the front when a tree edge reverses.
        const { group } = edges.get(wire.edge)
        group.parentNode.append(group)
      }
      map.querySelector('desc').textContent = model.steps[index].text + ' 轮末状态：' +
        cells.map((row, i) => 'rank ' + i + '：' + row.map((n, j) => labels[j] + ' ' + n).join('，')).join('；')
    },
  }
}
