// Source pixels (1080 × 1652), drawing pixels (880 × 871), attachment.
// Left and right are screen directions. The last weight is one across the
// face and falls off at the scalp, neck and shoulders.
// prettier-ignore
const points = [
  // Pupils
  [419,635,380,323,1], [642,625,566,351,1],
  // Eye contours, clockwise from the left corner
  [371,634,332,325,1], [391,624,349,300,1], [418,621,381,290,1],
  [445,625,410,305,1], [464,643,431,346,1], [445,648,412,367,1],
  [420,651,381,372,1], [395,647,347,357,1],
  [595,639,516,360,1], [616,617,538,337,1], [643,611,567,326,1],
  [667,611,590,330,1], [686,615,600,343,1], [668,630,585,372,1],
  [641,639,560,391,1], [615,642,531,385,1],
  // Brow ridges and glabella
  [356,562,285,245,1], [392,553,332,267,1], [424,559,390,274,1],
  [454,569,426,295,1], [491,588,461,340,1],
  [579,567,498,353,1], [610,551,534,330,1], [649,540,579,314,1],
  [689,546,624,312,1], [531,567,477,328,1],
  // Bridge, nose tip, alae and nostrils to the central plate
  [530,625,480,361,1], [531,689,477,377,1], [534,763,475,397,1],
  [476,767,426,398,1], [489,789,435,411,1], [503,782,454,406,1],
  [533,795,474,413,1], [562,779,493,408,1], [581,789,511,423,1],
  [594,769,520,412,1],
  // Lips to mask seam, lower lip to respirator
  [454,856,386,437,1], [494,854,428,431,1], [538,855,467,416,1],
  [581,852,507,436,1], [624,848,544,446,1], [515,842,452,418,1],
  [555,841,484,420,1], [499,870,431,445,1], [538,878,464,441,1],
  [577,867,496,452,1], [541,919,461,473,1],
  // Cheekbones and the jaw contour, temple to temple
  [324,564,242,286,1], [320,645,262,335,1], [328,719,290,371,1],
  [353,786,311,406,1], [389,859,340,445,1], [421,900,362,461,1],
  [478,944,414,471,1], [545,962,459,503,1], [609,951,498,483,1],
  [660,918,527,470,1], [695,874,563,453,1], [727,806,576,414,1],
  [750,728,594,387,1], [759,649,623,360,1], [748,563,655,317,1],
  [385,704,348,395,1], [450,690,420,395,1],
  [612,686,527,402,1], [687,690,565,407,1],
  // Forehead, hairline and cranial silhouette
  [536,471,489,247,1], [416,482,344,199,1], [660,467,605,220,1],
  [350,466,255,193,.98], [470,385,419,126,.96], [565,353,512,114,.95],
  [690,405,623,169,.95], [736,470,678,234,.95],
  [280,616,237,320,.75], [245,554,221,257,.75], [224,444,205,172,.8],
  [260,330,217,91,.74], [330,236,249,29,.7], [443,181,344,13,.66],
  [542,212,501,33,.73], [648,177,616,15,.66], [776,205,716,36,.67],
  [834,327,759,108,.7], [851,435,754,196,.62], [833,551,706,277,.6],
  [795,623,661,340,.6],
  // Ears, neck and jacket to the pedestal and shoulders
  [322,715,260,384,.58], [769,725,622,400,.58],
  [421,980,322,505,.39], [693,958,500,511,.43], [534,1053,454,556,.34],
  [273,1040,222,555,.16], [828,1017,582,578,.14],
  [123,1097,107,611,0], [958,1100,779,652,0], [511,1280,462,725,0],
  // Background and corners keep the UV domains closed.
  [0,0,0,0,0], [303,0,260,0,0], [540,0,440,0,0], [766,0,671,0,0],
  [1080,0,880,0,0], [1080,503,880,305,0], [1080,900,880,509,0],
  [1080,1652,880,871,0], [542,1652,440,871,0], [0,1652,0,871,0],
  [0,900,0,502,0], [0,518,0,292,0], [188,795,166,428,0], [884,799,743,447,0],
  [136,409,135,195,0], [935,387,833,175,0],
]

// Triangulated once in the mean face. Keep these indices fixed in both
// images: re-triangulating per pose lets samples jump across feature edges.
// prettier-ignore
const triangles = [
  34,40,43, 34,44,40, 43,33,34, 43,32,33, 34,30,35, 33,30,34, 32,31,33,
  40,46,43, 44,46,40, 43,46,45, 34,35,44, 43,39,32, 43,45,39, 44,36,41,
  35,36,44, 44,41,47, 33,31,30, 39,38,32, 44,47,46, 46,47,48, 35,37,36,
  30,29,35, 36,37,42, 46,48,45, 35,29,66, 31,29,30, 32,38,31, 45,38,39,
  48,55,45, 31,65,29, 38,64,31, 41,42,47, 36,42,41, 47,42,58, 45,55,38,
  37,66,67, 35,66,37, 48,57,56, 47,57,48, 48,56,55, 29,28,10, 65,7,6,
  47,58,57, 55,54,38, 56,93,55, 38,54,53, 66,17,16, 29,10,66, 60,37,67,
  29,65,6, 38,53,64, 66,10,17, 29,6,28, 65,31,64, 42,59,58, 7,8,0,
  65,8,7, 66,16,67, 10,11,17, 42,37,60, 65,64,8, 28,22,27, 6,22,28,
  7,5,6, 10,28,23, 57,92,93, 58,92,57, 59,92,58, 42,60,59, 10,23,11,
  17,11,1, 16,17,1, 28,27,23, 6,5,22, 23,27,24, 22,5,21, 64,9,8,
  67,16,15, 16,1,15, 64,52,51, 53,52,64, 7,0,5, 8,9,0, 67,15,61,
  54,91,53, 55,91,54, 57,93,56, 53,91,94, 11,12,1, 23,24,11, 1,12,13,
  67,61,60, 1,13,15, 60,61,90, 55,93,91, 11,24,12, 0,4,5, 9,2,3,
  5,4,21, 27,22,21, 27,21,68, 15,13,14, 24,25,12, 0,9,3, 64,51,9,
  15,14,62, 4,3,19, 0,3,4, 9,51,2, 53,94,111, 60,90,112, 15,62,61,
  59,60,112, 2,50,49, 4,20,21, 21,20,68, 51,89,50, 52,89,51, 12,25,13,
  27,68,24, 13,25,26, 14,13,26, 61,62,90, 3,2,19, 51,50,2, 14,26,63,
  20,19,69, 25,24,68, 4,19,20, 25,68,70, 14,63,62, 62,88,90, 62,63,88,
  25,70,26, 92,95,93, 59,95,92, 88,112,90, 19,18,69, 2,18,19, 50,76,49,
  89,76,50, 2,49,18, 20,69,68, 49,77,18, 26,70,75, 69,72,68, 52,53,111,
  93,98,91, 89,52,111, 59,112,95, 63,75,87, 76,111,77, 89,111,76, 18,77,71,
  76,77,49, 26,75,63, 88,63,87, 88,87,112, 69,71,72, 18,71,69, 70,68,73,
  68,72,73, 75,74,86, 70,74,75, 91,98,94, 95,98,93, 70,73,74, 71,78,79,
  77,78,71, 111,110,77, 104,86,114, 75,86,87, 73,82,83, 94,96,111, 98,96,94,
  111,96,109, 95,97,98, 112,97,95, 87,86,104, 78,113,79, 77,113,78, 72,71,79,
  72,79,80, 112,105,97, 74,73,83, 72,82,73, 86,85,114, 74,85,86, 111,109,110,
  112,87,104, 112,104,105, 113,99,79, 72,80,81, 72,81,82, 74,83,84, 81,101,82,
  113,110,99, 77,110,113, 85,84,103, 74,84,85, 83,101,102, 82,101,83, 80,100,81,
  98,107,108, 97,106,98, 81,100,101, 79,99,80, 84,102,103, 83,102,84, 114,85,103,
  114,103,104, 80,99,100, 98,106,107, 105,106,97, 96,108,109, 98,108,96,
]

const mesh = points.map(([x, y, u, v, pin]) => [x / 1080, y / 1652, u / 880, v / 871, pin])
export const pupils = mesh.slice(0, 2).map((point) => point.slice(0, 4))

// Small glints move along paired contours during the handoff. Each path
// follows the same ordered landmarks on both sides of the morph.
const contours = [
  [2, 3, 4, 5, 6, 7, 8, 9, 2],
  [10, 11, 12, 13, 14, 15, 16, 17, 10],
  [18, 19, 20, 21],
  [23, 24, 25, 26],
  [27, 28, 29, 30],
  [31, 32, 33, 34, 35, 36, 37],
  [38, 39, 40, 41, 42],
  [49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63],
]
const glints = []
for (const path of contours) {
  for (let i = 1; i < path.length; i++) {
    const a = mesh[path[i - 1]],
      b = mesh[path[i]]
    const steps = Math.ceil(210 * Math.hypot(b[2] - a[2], b[3] - a[3]))
    for (let j = 0; j < steps; j++) {
      for (let k = 0; k < 5; k++) glints.push(a[k] + ((b[k] - a[k]) * j) / steps)
    }
  }
}

// A particle stores both UVs, so reversing the transition never changes
// which pair of texels it follows. Generate the buffer only on density changes.
export function register(cells) {
  const count = cells * cells
  const base = count + mesh.length
  const extra = Math.ceil(cells * 0.52)
  const traceStart = base + extra * extra
  const data = new Float32Array(traceStart * 5 + glints.length)
  rasterize(data, 0, cells, 2, 0, 0, 1, 1)
  // Include the actual control points even on a coarse mobile lattice.
  mesh.forEach((point, i) => data.set(point, (count + i) * 5))

  // The tiny plates at the mouth and bridge correspond to large areas in
  // the photograph. Sample a second lattice from the human side to prevent
  // gaps before the plates contract. It retires as the relief takes over.
  rasterize(data, base, extra, 0, 0.24, 0.225, 0.52, 0.385)
  data.set(glints, traceStart * 5)
  return { data, base, traceStart }
}

function rasterize(data, start, cells, axis, left, top, width, height) {
  const other = 2 - axis
  let seed = 7341
  const offset = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return 0.34 + (0.32 * seed) / 4294967296
  }
  for (let i = 0; i < cells * cells; i++) {
    const j = (start + i) * 5 + axis
    data[j] = left + (width * ((i % cells) + offset())) / cells
    data[j + 1] = top + (height * (Math.floor(i / cells) + offset())) / cells
  }

  // Use the same barycentric coordinates in both versions of each triangle.
  for (let i = 0; i < triangles.length; i += 3) {
    const a = mesh[triangles[i]],
      b = mesh[triangles[i + 1]],
      c = mesh[triangles[i + 2]]
    const ax = a[axis],
      ay = a[axis + 1]
    const bx = b[axis] - ax,
      by = b[axis + 1] - ay
    const cx = c[axis] - ax,
      cy = c[axis + 1] - ay
    const area = bx * cy - by * cx
    const x0 = Math.max(0, Math.floor((cells * (ax + Math.min(0, bx, cx) - left)) / width))
    const y0 = Math.max(0, Math.floor((cells * (ay + Math.min(0, by, cy) - top)) / height))
    const x1 = Math.min(cells, Math.ceil((cells * (ax + Math.max(0, bx, cx) - left)) / width))
    const y1 = Math.min(cells, Math.ceil((cells * (ay + Math.max(0, by, cy) - top)) / height))
    for (let y = y0; y < y1; y++) {
      for (let x = x0; x < x1; x++) {
        const j = (start + y * cells + x) * 5
        const u = data[j + axis] - ax,
          v = data[j + axis + 1] - ay
        const wb = (u * cy - v * cx) / area,
          wc = (v * bx - u * by) / area
        const wa = 1 - wb - wc
        if (Math.min(wa, wb, wc) < -1e-7) continue
        data[j + other] = wa * a[other] + wb * b[other] + wc * c[other]
        data[j + other + 1] = wa * a[other + 1] + wb * b[other + 1] + wc * c[other + 1]
        data[j + 4] = wa * a[4] + wb * b[4] + wc * c[4]
      }
    }
  }
}
