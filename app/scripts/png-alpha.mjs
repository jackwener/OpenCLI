#!/usr/bin/env node
import { deflateSync, inflateSync } from 'node:zlib';
import { readFileSync, writeFileSync } from 'node:fs';

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

const crcTable = new Uint32Array(256);
for (let n = 0; n < 256; n += 1) {
  let c = n;
  for (let k = 0; k < 8; k += 1) {
    c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  crcTable[n] = c >>> 0;
}

function crc32(buffer) {
  let c = 0xffffffff;
  for (const byte of buffer) {
    c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function readPng(path) {
  const data = readFileSync(path);
  if (!data.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new Error(`${path}: not a PNG`);
  }

  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  const idat = [];

  for (let offset = 8; offset < data.length;) {
    const length = data.readUInt32BE(offset);
    const type = data.subarray(offset + 4, offset + 8).toString('ascii');
    const chunk = data.subarray(offset + 8, offset + 8 + length);
    offset += 12 + length;

    if (type === 'IHDR') {
      width = chunk.readUInt32BE(0);
      height = chunk.readUInt32BE(4);
      bitDepth = chunk[8];
      colorType = chunk[9];
      interlace = chunk[12];
    } else if (type === 'IDAT') {
      idat.push(chunk);
    } else if (type === 'IEND') {
      break;
    }
  }

  if (bitDepth !== 8 || interlace !== 0 || ![2, 6].includes(colorType)) {
    throw new Error(`${path}: expected non-interlaced 8-bit RGB/RGBA PNG`);
  }

  const channels = colorType === 6 ? 4 : 3;
  const rowBytes = width * channels;
  const raw = inflateSync(Buffer.concat(idat));
  const pixels = Buffer.alloc(width * height * 4);
  const prev = Buffer.alloc(rowBytes);
  const row = Buffer.alloc(rowBytes);

  let inOffset = 0;
  for (let y = 0; y < height; y += 1) {
    const filter = raw[inOffset];
    inOffset += 1;
    raw.copy(row, 0, inOffset, inOffset + rowBytes);
    inOffset += rowBytes;

    for (let x = 0; x < rowBytes; x += 1) {
      const left = x >= channels ? row[x - channels] : 0;
      const up = prev[x];
      const upLeft = x >= channels ? prev[x - channels] : 0;
      let predictor = 0;
      if (filter === 1) predictor = left;
      else if (filter === 2) predictor = up;
      else if (filter === 3) predictor = Math.floor((left + up) / 2);
      else if (filter === 4) {
        const p = left + up - upLeft;
        const pa = Math.abs(p - left);
        const pb = Math.abs(p - up);
        const pc = Math.abs(p - upLeft);
        predictor = pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft;
      } else if (filter !== 0) {
        throw new Error(`${path}: unsupported PNG filter ${filter}`);
      }
      row[x] = (row[x] + predictor) & 0xff;
    }

    for (let x = 0; x < width; x += 1) {
      const src = x * channels;
      const dst = (y * width + x) * 4;
      pixels[dst] = row[src];
      pixels[dst + 1] = row[src + 1];
      pixels[dst + 2] = row[src + 2];
      pixels[dst + 3] = channels === 4 ? row[src + 3] : 255;
    }
    row.copy(prev);
  }

  return { width, height, pixels };
}

function writePng(path, image) {
  const { width, height, pixels } = image;
  const rowBytes = width * 4;
  const raw = Buffer.alloc((rowBytes + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (rowBytes + 1);
    raw[rowStart] = 0;
    pixels.copy(raw, rowStart + 1, y * rowBytes, (y + 1) * rowBytes);
  }

  const chunks = [];
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  chunks.push(makeChunk('IHDR', ihdr));
  chunks.push(makeChunk('IDAT', deflateSync(raw, { level: 9 })));
  chunks.push(makeChunk('IEND', Buffer.alloc(0)));
  writeFileSync(path, Buffer.concat([PNG_SIGNATURE, ...chunks]));
}

function makeChunk(type, data) {
  const typeBuffer = Buffer.from(type, 'ascii');
  const chunk = Buffer.alloc(12 + data.length);
  chunk.writeUInt32BE(data.length, 0);
  typeBuffer.copy(chunk, 4);
  data.copy(chunk, 8);
  chunk.writeUInt32BE(crc32(Buffer.concat([typeBuffer, data])), 8 + data.length);
  return chunk;
}

function isBackgroundLike(r, g, b, threshold) {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const luma = (r * 299 + g * 587 + b * 114) / 1000;
  return luma >= threshold && max - min <= 18;
}

function removeEdgeWhite(image, threshold) {
  const { width, height, pixels } = image;
  const seen = new Uint8Array(width * height);
  const queue = [];

  function enqueue(x, y) {
    if (x < 0 || y < 0 || x >= width || y >= height) return;
    const i = y * width + x;
    if (seen[i]) return;
    const p = i * 4;
    if (!isBackgroundLike(pixels[p], pixels[p + 1], pixels[p + 2], threshold)) return;
    seen[i] = 1;
    queue.push(i);
  }

  for (let x = 0; x < width; x += 1) {
    enqueue(x, 0);
    enqueue(x, height - 1);
  }
  for (let y = 1; y < height - 1; y += 1) {
    enqueue(0, y);
    enqueue(width - 1, y);
  }

  for (let q = 0; q < queue.length; q += 1) {
    const i = queue[q];
    const x = i % width;
    const y = Math.floor(i / width);
    enqueue(x + 1, y);
    enqueue(x - 1, y);
    enqueue(x, y + 1);
    enqueue(x, y - 1);
  }

  for (const i of queue) {
    pixels[i * 4 + 3] = 0;
  }

  return queue.length;
}

function removeAllWhite(image, threshold) {
  const { width, height, pixels } = image;
  let changed = 0;

  for (let i = 0; i < width * height; i += 1) {
    const p = i * 4;
    if (isBackgroundLike(pixels[p], pixels[p + 1], pixels[p + 2], threshold)) {
      pixels[p + 3] = 0;
      changed += 1;
    }
  }

  return changed;
}

function alphaStats(path) {
  const { pixels } = readPng(path);
  let min = 255;
  let max = 0;
  for (let i = 3; i < pixels.length; i += 4) {
    const alpha = pixels[i];
    min = Math.min(min, alpha);
    max = Math.max(max, alpha);
  }
  return { min, max };
}

const [command, ...args] = process.argv.slice(2);

if (command === 'edge-white-to-alpha') {
  const [input, output, thresholdArg] = args;
  if (!input || !output) {
    throw new Error('usage: png-alpha.mjs edge-white-to-alpha <input> <output> [threshold]');
  }
  const threshold = thresholdArg ? Number(thresholdArg) : 246;
  const image = readPng(input);
  const existingAlpha = alphaStats(input);
  if (existingAlpha.min === 0) {
    writePng(output, image);
    console.log(`${input}: preserved existing alpha ${existingAlpha.min}..${existingAlpha.max}`);
    process.exit(0);
  }
  const changed = removeEdgeWhite(image, threshold);
  if (changed === 0) {
    throw new Error(`${input}: no edge-connected white background pixels found`);
  }
  writePng(output, image);
} else if (command === 'assert-real-alpha') {
  if (args.length === 0) {
    throw new Error('usage: png-alpha.mjs assert-real-alpha <png>...');
  }
  for (const path of args) {
    const { min, max } = alphaStats(path);
    if (min !== 0 || max !== 255) {
      throw new Error(`${path}: expected real alpha range 0..255, got ${min}..${max}`);
    }
    console.log(`${path}: alpha ${min}..${max}`);
  }
} else if (command === 'white-to-alpha') {
  const [input, output, thresholdArg] = args;
  if (!input || !output) {
    throw new Error('usage: png-alpha.mjs white-to-alpha <input> <output> [threshold]');
  }
  const threshold = thresholdArg ? Number(thresholdArg) : 246;
  const image = readPng(input);
  const changed = removeAllWhite(image, threshold);
  if (changed === 0) {
    throw new Error(`${input}: no white background pixels found`);
  }
  writePng(output, image);
} else {
  throw new Error(`unknown command: ${command || '(missing)'}`);
}
