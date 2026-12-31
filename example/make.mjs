// Draws the example's pictures and film into example/media. Nothing in them
// comes from anywhere: flat shapes and a test pattern. The film needs ffmpeg.
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { crc32, deflateSync } from 'node:zlib';

const WIDTH = 720;
const HEIGHT = 900;
const out = (name) => fileURLToPath(new URL(`media/${name}`, import.meta.url));

function chunk(type, data) {
  const body = Buffer.concat([Buffer.from(type), data]);
  const head = Buffer.alloc(4);
  head.writeUInt32BE(data.length);
  const tail = Buffer.alloc(4);
  tail.writeUInt32BE(crc32(body));
  return Buffer.concat([head, body, tail]);
}

/** An RGB PNG of `colour(x, y)`. */
function png(name, colour) {
  const rows = Buffer.alloc((WIDTH * 3 + 1) * HEIGHT);
  for (let y = 0; y < HEIGHT; y += 1) {
    for (let x = 0; x < WIDTH; x += 1) rows.set(colour(x, y), y * (WIDTH * 3 + 1) + 1 + x * 3);
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(WIDTH, 0);
  header.writeUInt32BE(HEIGHT, 4);
  header.set([8, 2, 0, 0, 0], 8);
  const file = Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(rows, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
  writeFileSync(out(name), file);
}

const mix = (a, b, t) => a.map((value, i) => Math.round(value + (b[i] - value) * t));
const inCircle = (x, y, cx, cy, r) => (x - cx) ** 2 + (y - cy) ** 2 <= r * r;
const inBox = (x, y, left, top, right, bottom) => x >= left && x < right && y >= top && y < bottom;

function scene(sky, ground, wall, roof, sun) {
  return (x, y) => {
    if (sun && inCircle(x, y, 560, 170, 70)) return sun;
    if (inBox(x, y, 320, 560, 400, 700)) return [70, 48, 40];
    if (inBox(x, y, 200, 440, 520, 700)) return wall;
    if (y >= 280 && y < 440 && Math.abs(x - 360) <= (y - 280) * 1.3) return roof;
    if (y >= 660) return mix(ground, [20, 30, 20], (y - 660) / 500);
    return mix(sky[0], sky[1], y / 660);
  };
}

const DAY = [
  [120, 180, 235],
  [215, 235, 250],
];
const EVENING = [
  [60, 40, 110],
  [240, 150, 100],
];

png('before.png', scene(DAY, [120, 170, 90], [200, 200, 205], [120, 120, 130], null));
png('after.png', scene(DAY, [90, 165, 70], [245, 225, 180], [190, 80, 60], [255, 215, 80]));
png('still.png', scene(EVENING, [60, 90, 70], [250, 200, 120], [110, 50, 60], [255, 240, 200]));

// A box with a marked front, seen from twelve sides.
const FACES = [
  { corners: [0, 1, 3, 2], colour: [220, 90, 80] },
  { corners: [1, 5, 7, 3], colour: [90, 160, 220] },
  { corners: [5, 4, 6, 7], colour: [110, 190, 110] },
  { corners: [4, 0, 2, 6], colour: [230, 190, 80] },
  { corners: [2, 3, 7, 6], colour: [235, 235, 240] },
];

function inside(x, y, points) {
  let odd = false;
  for (let i = 0, j = points.length - 1; i < points.length; j = i, i += 1) {
    const [ax, ay] = points[i];
    const [bx, by] = points[j];
    if (ay > y !== by > y && x < ((bx - ax) * (y - ay)) / (by - ay) + ax) odd = !odd;
  }
  return odd;
}

for (let frame = 0; frame < 12; frame += 1) {
  const turn = (frame / 12) * Math.PI * 2;
  const corners = Array.from({ length: 8 }, (_, i) => {
    const [x, y, z] = [i & 1 ? 1 : -1, i & 2 ? 1 : -1, i & 4 ? -1 : 1];
    const rx = x * Math.cos(turn) + z * Math.sin(turn);
    const rz = z * Math.cos(turn) - x * Math.sin(turn);
    const tilt = 0.45;
    const ry = y * Math.cos(tilt) - rz * Math.sin(tilt);
    const depth = rz * Math.cos(tilt) + y * Math.sin(tilt);
    const scale = 190 * (1 + depth * 0.08);
    return { point: [360 + rx * scale, 450 - ry * scale], depth };
  });
  const seen = FACES.map((face) => ({
    ...face,
    points: face.corners.map((i) => corners[i].point),
    depth: face.corners.reduce((sum, i) => sum + corners[i].depth, 0),
  })).sort((a, b) => b.depth - a.depth);
  png(`turn-${String(frame + 1).padStart(2, '0')}.png`, (x, y) => {
    const face = seen.find((candidate) => inside(x, y, candidate.points));
    return face ? face.colour : mix([52, 58, 70], [24, 27, 34], y / HEIGHT);
  });
}

execFileSync(
  'ffmpeg',
  [
    ['-y', '-loglevel', 'error'],
    ['-f', 'lavfi', '-i', 'testsrc2=size=480x600:rate=12:duration=4'],
    ['-f', 'lavfi', '-i', 'sine=frequency=330:duration=4'],
    ['-af', 'volume=0.2', '-c:v', 'libx264', '-preset', 'veryslow', '-crf', '30', '-g', '12', '-pix_fmt', 'yuv420p'],
    ['-c:a', 'aac', '-b:a', '48k', '-movflags', '+faststart', out('film.mp4')],
  ].flat(),
);
