import { deflateSync } from 'node:zlib';

const crcTable = Uint32Array.from({ length: 256 }, (_, value) => {
  let crc = value;
  for (let bit = 0; bit < 8; bit++) crc = (crc & 1) ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
  return crc >>> 0;
});

function crc32(data) {
  let crc = 0xffffffff;
  for (const byte of data) crc = crcTable[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const name = Buffer.from(type);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const checksum = Buffer.alloc(4);
  checksum.writeUInt32BE(crc32(Buffer.concat([name, data])));
  return Buffer.concat([length, name, data, checksum]);
}

function insideRoundedRect(x, y, left, top, right, bottom, radius) {
  const cx = Math.max(left + radius, Math.min(x, right - radius));
  const cy = Math.max(top + radius, Math.min(y, bottom - radius));
  return (x - cx) ** 2 + (y - cy) ** 2 <= radius ** 2;
}

export function makeInstanceIcon(color, size) {
  if (!/^#[0-9a-fA-F]{6}$/.test(color) || ![192, 512].includes(size)) throw new TypeError('Invalid icon color or size.');
  const rgb = color.slice(1).match(/../g).map((part) => Number.parseInt(part, 16));
  const scale = size / 512;
  const samples = 4;
  const rowBytes = size * 3 + 1;
  const raw = Buffer.alloc(rowBytes * size);
  for (let y = 0; y < size; y++) {
    const row = y * rowBytes;
    raw[row] = 0;
    for (let x = 0; x < size; x++) {
      let red = 0; let green = 0; let blue = 0;
      for (let sy = 0; sy < samples; sy++) {
        for (let sx = 0; sx < samples; sx++) {
          const px = (x + (sx + 0.5) / samples) / scale;
          const py = (y + (sy + 0.5) / samples) / scale;
          const firstBar = insideRoundedRect(px, py, 160, 169, 220, 344, 8);
          const secondBar = insideRoundedRect(px, py, 251, 169, 353, 287, 8);
          if (firstBar || secondBar) {
            red += 255; green += 255; blue += 255;
          } else {
            const light = 1.08 - 0.16 * ((px + py) / 1024);
            red += Math.min(255, Math.round(rgb[0] * light));
            green += Math.min(255, Math.round(rgb[1] * light));
            blue += Math.min(255, Math.round(rgb[2] * light));
          }
        }
      }
      const offset = row + 1 + x * 3;
      raw[offset] = Math.round(red / (samples * samples));
      raw[offset + 1] = Math.round(green / (samples * samples));
      raw[offset + 2] = Math.round(blue / (samples * samples));
    }
  }

  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header[8] = 8;
  header[9] = 2;
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([signature, chunk('IHDR', header), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
