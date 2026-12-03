import { readFile, writeFile } from 'node:fs/promises';
import { chromium } from '@playwright/test';

// Run with npm ci installed. Render the actual SVG, including its transparent corners.
const svg = await readFile(new URL('../icon.svg', import.meta.url), 'utf8');
const sizes = [16, 20, 24, 32, 40, 48, 64, 128, 256];
const browser = await chromium.launch({ channel: process.platform === 'win32' ? 'msedge' : 'chromium' });
let frames;
try {
  const page = await browser.newPage();
  frames = await page.evaluate(async ({ svg, sizes }) => {
    const source = new DOMParser().parseFromString(svg, 'image/svg+xml').documentElement;
    const pngs = [];
    for (const size of sizes) {
      source.setAttribute('width', size);
      source.setAttribute('height', size);
      const image = new Image();
      image.src = 'data:image/svg+xml,' + encodeURIComponent(new XMLSerializer().serializeToString(source));
      await image.decode();
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = size;
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(image, 0, 0);
      const pixels = ctx.getImageData(0, 0, size, size).data;
      let green = 0, sunrise = 0;
      for (let i = 0; i < pixels.length; i += 4) {
        if (pixels[i + 3] < 240) continue;
        if (pixels[i] < 80 && pixels[i + 1] > pixels[i] && pixels[i + 1] > pixels[i + 2]) green++;
        if (pixels[i] > 160 && pixels[i + 1] > 150 && pixels[i + 2] < pixels[i + 1]) sunrise++;
      }
      if (green < size * size / 3 || sunrise < size * size / 20) throw Error('Incomplete Daymark artwork at ' + size + 'px');
      pngs.push(canvas.toDataURL('image/png').split(',')[1]);
    }
    return pngs;
  }, { svg, sizes });
} finally {
  await browser.close();
}

// ICO directory followed by one 32-bit PNG for each Windows display size.
const images = frames.map(base64 => Buffer.from(base64, 'base64'));
const header = Buffer.alloc(6 + 16 * sizes.length);
header.writeUInt16LE(1, 2);
header.writeUInt16LE(sizes.length, 4);
let offset = header.length;
for (const [i, size] of sizes.entries()) {
  const entry = 6 + 16 * i;
  header[entry] = header[entry + 1] = size === 256 ? 0 : size;
  header.writeUInt16LE(1, entry + 4);
  header.writeUInt16LE(32, entry + 6);
  header.writeUInt32LE(images[i].length, entry + 8);
  header.writeUInt32LE(offset, entry + 12);
  offset += images[i].length;
}
const icon = Buffer.concat([header, ...images]);
await writeFile(new URL('daymark.ico', import.meta.url), icon);
await writeFile(new URL('../../web/favicon.ico', import.meta.url), icon);
