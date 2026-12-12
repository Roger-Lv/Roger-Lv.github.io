// The recent publishing months become strata. Adjacent bins control the folds.
const { sin, cos, PI, pow, abs, exp } = Math
function noise(x) {
  const i = Math.floor(x),
    u = x - i,
    hash = (v) => sin(42 * v + 53) * 0.5 + cos(11.37 * v) * 0.5
  return hash(i) + (hash(i + 1) - hash(i)) * u * u * (3 - 2 * u)
}
let strata = [],
  film
export function draw({ ctx: c, w, h, x, y, time: t, index, list, dirty }) {
  const seed = list.length
  if (dirty) {
    film = document.createElement('canvas')
    film.width = film.height = 220
    const pen = film.getContext('2d'),
      pix = pen.createImageData(220, 220)
    for (let i = 0; i < pix.data.length; i += 4) {
      pix.data[i + 3] = Math.random() * 37
    }
    pen.putImageData(pix, 0, 0)
    strata = ['#ef9165', '#de7459', '#c75a45', '#9d4140', '#703740', '#492e39', '#292434', '#171928'].map(
      (color, i) => {
        const tile = document.createElement('canvas')
        tile.width = w * 1.3
        tile.height = h
        const ink = tile.getContext('2d')
        const grad = ink.createLinearGradient(0, h * (0.39 + i * 0.07), 0, h * (0.68 + i * 0.06))
        grad.addColorStop(0, color)
        grad.addColorStop(1, i < 6 ? '#ffa273' : '#151421')
        ink.fillStyle = grad
        ink.beginPath()
        ink.moveTo(0, h)
        for (let j = 0; j < tile.width; j++) {
          let a = j / w - 0.15,
            s = i * 87 + index * 19.23,
            rough = 0
          for (let f = 1; f < 850; f *= 2) rough += noise(a * f * 6 + s) * pow(f, -0.83) * 0.066
          let v =
            0.54 +
            i * 0.051 +
            rough +
            0.075 * sin(5 * a + i * 0.95) -
            0.09 * exp(-(((a - 0.75) * 8) ** 2))
          ink.lineTo(j, v * h)
        }
        ink.lineTo(tile.width, h)
        ink.fill()
        return tile
      },
    )
  }
  const sunX = w * (0.74 + 0.023 * sin(0.14 * t) + 0.04 * (x - 0.5)),
    sunY = h * (0.4 + 0.05 * sin(t * 0.14) + 0.008 * index)
  const sky = c.createLinearGradient(0, 0, 0, h * 0.55)
  sky.addColorStop(0, '#dbd7d6')
  sky.addColorStop(0.6, '#ffdfbc')
  sky.addColorStop(1, '#ffac6b')
  c.fillStyle = sky
  c.fillRect(0, 0, w, h)
  c.fillStyle = '#ff4821'
  c.beginPath()
  c.arc(sunX, sunY, Math.min(w * 0.17, h * (0.12 + Math.sqrt(seed) * 0.009)), 0, PI * 2)
  c.fill()
  strata.forEach((tile, i) =>
    c.drawImage(tile, -w * (0.15 + 0.019 * sin(0.12 * t + i) + 0.014 * i * (x - 0.5)), 0),
  )
  c.fillStyle = c.createPattern(film, 'repeat')
  c.fillRect(0, 0, w, h)
}
