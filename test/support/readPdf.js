// test/support/readPdf.js
//
// A PDF made by PDFKit, read back from the finished file: for each page, its
// texts and the lines across it, in points from the top left corner.

import { inflateSync } from 'node:zlib';

export function readPdf(file) {
  const objects = new Map();
  for (const [, id, body] of file.toString('latin1').matchAll(/\n(\d+) 0 obj\n([\s\S]*?)\nendobj/g)) objects.set(id, body);
  const other = (body, key) => objects.get(body.match(new RegExp(`/${key} \\[?(\\d+) 0 R`))[1]);
  const stream = (body) => inflateSync(Buffer.from(body.slice(body.indexOf('stream\n') + 7, body.lastIndexOf('\nendstream')), 'latin1')).toString('latin1');

  // What a font's codes stand for, each with its width in thousandths. In the
  // fonts PDFKit takes from a file, a code can be several letters ("fi"). The
  // only other font here is Courier, where every letter is 600 wide.
  function decoder(font) {
    if (!font.includes('/Type0')) return (hex) => [...Buffer.from(hex, 'hex').toString('latin1')].map((letter) => [letter, 600]);
    const letters = [...stream(other(font, 'ToUnicode')).matchAll(/\[([^\]]*)\]/g)]
      .flatMap(([, list]) => [...list.matchAll(/<([^>]*)>/g)])
      .map(([, hex]) => Buffer.from(hex.replaceAll(' ', ''), 'hex').swap16().toString('utf16le'));
    const widths = other(font, 'DescendantFonts').match(/\/W \[0 \[([^\]]*)\]/)[1].split(' ').map(Number);
    return (hex) => hex.match(/.{4}/g).map((code) => [letters[parseInt(code, 16)], widths[parseInt(code, 16)]]);
  }

  const pages = [...objects.values()].find((body) => body.includes('/Type /Pages')).match(/\/Kids \[([^\]]*)\]/)[1];
  return [...pages.matchAll(/(\d+) 0 R/g)].map(([, id]) => {
    const page = objects.get(id);
    const [width, height] = page.match(/\/MediaBox \[0 0 ([\d.]+) ([\d.]+)\]/).slice(1).map(Number);
    const fonts = Object.fromEntries([...other(page, 'Resources').matchAll(/\/(F\d+) (\d+) 0 R/g)].map(([, name, font]) => [name, decoder(objects.get(font))]));
    const drawn = stream(other(page, 'Contents'));

    const texts = [...drawn.matchAll(/BT\n([\s\S]*?)\nET/g)].map(([, block]) => {
      const [x, y] = block.match(/([\d.-]+) ([\d.-]+) Tm/).slice(1).map(Number);
      const [, name, size] = block.match(/\/(F\d+) ([\d.]+) Tf/);
      let text = '';
      let units = 0;
      // Codes, and how far to move back between them (kerning).
      for (const [, hex, back] of block.match(/\[(.*)\] TJ/)[1].matchAll(/<([^>]*)>|([\d.-]+)/g)) {
        if (back) units -= Number(back);
        else for (const [letter, wide] of fonts[name](hex)) { text += letter; units += wide; }
      }
      const base = height - y;
      return { text: text.trimEnd(), x, right: x + units * size / 1000, top: base - 0.73 * size, bottom: base + 0.2 * size };
    });
    const lines = [...drawn.matchAll(/([\d.]+) ([\d.]+) m\n([\d.]+) \2 l/g)].map(([, x, y, right]) => ({ x: Number(x), right: Number(right), y: Number(y) }));
    return { width, height, texts, lines };
  });
}
