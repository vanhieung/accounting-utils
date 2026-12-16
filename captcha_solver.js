const glyphs = require('./captcha-glyphs.json');

const glyphsBySignature = new Map();
for (const glyph of glyphs) {
  const bucket = glyphsBySignature.get(glyph.sig);
  if (bucket) bucket.push(glyph);
  else glyphsBySignature.set(glyph.sig, [glyph]);
}

function extractCaptchaCharPaths(svg) {
  const paths = [];
  for (const match of svg.matchAll(/<path\b([^>]*?)\/?>/g)) {
    const attributes = match[1] || '';
    if (/\bstroke\s*=/.test(attributes)) continue;
    const d = /\bd\s*=\s*"([^"]+)"/.exec(attributes)?.[1];
    if (d) paths.push(d);
  }
  return paths;
}

function pathBounds(d) {
  const values = d.match(/-?\d+(?:\.\d+)?/g);
  if (!values || values.length < 2) return null;

  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (let index = 0; index + 1 < values.length; index += 2) {
    const x = Number(values[index]);
    const y = Number(values[index + 1]);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
    minX = Math.min(minX, x);
    maxX = Math.max(maxX, x);
    minY = Math.min(minY, y);
    maxY = Math.max(maxY, y);
  }

  return { minX, w: maxX - minX, h: maxY - minY };
}

function matchGlyph(d) {
  const bucket = glyphsBySignature.get(d.replace(/[^A-Za-z]/g, ''));
  if (!bucket?.length) return null;
  if (bucket.length === 1) return bucket[0].char;

  const bounds = pathBounds(d);
  if (!bounds) return null;
  let best = bucket[0];
  let bestDistance = Infinity;
  for (const glyph of bucket) {
    const distance = Math.abs(glyph.w - bounds.w) + Math.abs(glyph.h - bounds.h);
    if (distance < bestDistance) {
      bestDistance = distance;
      best = glyph;
    }
  }
  return best.char;
}

function solveSvgCaptcha(svg) {
  if (typeof svg !== 'string' || !svg.includes('<path')) return null;

  const decoded = [];
  for (const d of extractCaptchaCharPaths(svg)) {
    const bounds = pathBounds(d);
    const char = matchGlyph(d);
    if (!bounds || !char) return null;
    decoded.push({ x: bounds.minX, char });
  }
  if (!decoded.length) return null;

  decoded.sort((a, b) => a.x - b.x);
  return decoded.map(item => item.char).join('');
}

module.exports = { solveSvgCaptcha };
