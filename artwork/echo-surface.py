"""Draw the homepage's echo study. Output a standalone vector master on stdout."""

from math import cos, exp, hypot, tanh
import sys

WIDTH, HEIGHT = 1536, 880
NX, NY = 192, 66
XMIN, XMAX = -3.7, 4.45
YMIN, YMAX = -2.0, 1.9
SECTION = 42
PAPER = "#e2e9eb"
INK = "#233e4d"
BLUE = "#256783"
pieces = []


def emit(markup):
    pieces.append(markup)


def line(points, color, width, extra=""):
    emit(f'<path d="{path(points)}" fill="none" stroke="{color}" stroke-width="{width}" {extra}/>')


def path(points):
    return "M" + " ".join(f"{x:.2f},{y:.2f}" for x, y in points)


def packet(x, y, source_x, source_y, amplitude):
    # The compact leading pulse leaves a long, weaker train in its wake.
    dx = x - source_x
    radius = hypot(dx, 1.08 * (y - source_y))
    decay = 1.50 - 0.52 * tanh(dx * 1.4)
    phase = 3.45 * radius + 0.080 * radius ** 2
    return amplitude * exp(-decay * (radius / 1.62) ** 1.32) * cos(phase)


def surface(x, y):
    return packet(x, y, -1.13, -0.63, 1.44) + packet(x, y, 0.42, 0.52, 1.12)


def lerp_color(a, b, t):
    return "#" + "".join(f"{round(i + (j - i) * t):02x}" for i, j in zip(a, b))


def main():
    xs = [XMIN + (XMAX - XMIN) * j / NX for j in range(NX + 1)]
    ys = [YMIN + (YMAX - YMIN) * i / NY for i in range(NY + 1)]
    heights = [[surface(x, y) for x in xs] for y in ys]

    def project(x, y, z):
        return (x + 0.48 * y, -0.095 * x + 0.64 * y - 1.33 * z)

    mesh = [[project(x, y, z) for x, z in zip(xs, row)] for y, row in zip(ys, heights)]
    points = [p for row in mesh for p in row]
    left, right = min(p[0] for p in points), max(p[0] for p in points)
    top, bottom = min(p[1] for p in points), max(p[1] for p in points)
    scale = min((WIDTH - 128) / (right - left), 566 / (bottom - top))

    def place(p):
        return (WIDTH / 2 + (p[0] - (left + right) / 2) * scale,
                320 + (p[1] - (top + bottom) / 2) * scale)

    mesh = [[place(p) for p in row] for row in mesh]
    emit(f'<svg xmlns="http://www.w3.org/2000/svg" width="{WIDTH}" height="{HEIGHT}" viewBox="0 0 {WIDTH} {HEIGHT}">')
    emit('<title>Echoes</title><desc>Two disturbances overlap on a still surface. The blue section is sampled again beneath the field.</desc>')
    emit(f'<rect width="100%" height="100%" fill="{PAPER}"/>')
    emit('<defs>')
    # A continuous wash changes with the local slope, like ink on the leeward side.
    for i, y in enumerate(ys[1:], 1):
        a, b = mesh[i][0], mesh[i][-1]
        emit(f'<linearGradient id="r{i}" gradientUnits="userSpaceOnUse" x1="{a[0]:.2f}" x2="{b[0]:.2f}" y1="0" y2="0">')
        for j in range(0, NX + 1, 4):
            x = xs[j]
            slope = (surface(x + 0.015, y) - surface(x - 0.015, y)) / 0.03
            depth = 0.33 - 0.26 * tanh(slope * 1.75)
            color = lerp_color((241, 245, 244), (160, 181, 191), depth)
            emit(f'<stop offset="{j / NX:.4f}" stop-color="{color}"/>')
        emit('</linearGradient>')
    emit('</defs><g stroke-linejoin="round" stroke-linecap="round">')
    for i in range(1, NY + 1):
        back, front = mesh[i - 1], mesh[i]
        outline = path(back + list(reversed(front))) + "Z"
        emit(f'<path d="{outline}" fill="url(#r{i})"/>')
        line(back, "#506b79" if (i - 1) % 4 else INK, 1.38 if (i - 1) % 4 else 2.04)
        for j in range(0, NX + 1, 6):
            line([back[j], front[j]], "#758c96" if j % 24 else "#4b6877", 1.08 if j % 24 else 1.62)
        line(front, "#566f7d" if i % 4 else INK, 1.38 if i % 4 else 2.04)
        if i - 1 == SECTION:
            line(back, BLUE, 5.4)
        if i == SECTION:
            line(front, BLUE, 5.4)
    # Use the same samples in the flat section. Its A marks correspond to the surface cut.
    section = mesh[SECTION]
    x0, x1 = 142, WIDTH - 142
    base, gain = 752, 68
    line([(x0, base), (x1, base)], "#91a2a9", 1.3, 'stroke-dasharray="5 9"')
    for j in range(0, NX + 1, 12):
        u = x0 + (x1 - x0) * j / NX
        tick = 6 if j % 48 else 11
        line([(u, base - tick / 2), (u, base + tick / 2)], "#92a2a8", 1.3)
    trace = [(x0 + (x1 - x0) * j / NX, base - gain * z) for j, z in enumerate(heights[SECTION])]
    line(trace, BLUE, 3.5)
    for point, label, anchor, sign in [(section[0], 'A', 'end', -1), (section[-1], 'A′', 'start', 1),
                                        (trace[0], 'A', 'end', -1), (trace[-1], 'A′', 'start', 1)]:
        x, y = point
        emit(f'<circle cx="{x:.2f}" cy="{y:.2f}" r="3.6" fill="{BLUE}"/>')
        emit(f'<text x="{x + sign * 15:.2f}" y="{y + 8:.2f}" text-anchor="{anchor}" fill="{INK}" '
             f'font-family="Georgia,serif" font-style="italic" font-size="26">{label}</text>')
    emit('</g></svg>')
    sys.stdout.write("\n".join(pieces))


if __name__ == "__main__":
    main()
