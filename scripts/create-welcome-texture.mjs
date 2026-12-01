import { writeFileSync } from 'node:fs';
// Original vector halftone: a flowing white dot field echoes Mewa's wave mark.
// No reference-site art or remote assets are included in the shipped page.
const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1200 700">
<defs>
  <pattern id="fine" width="5" height="5" patternUnits="userSpaceOnUse"><circle cx="2.5" cy="2.5" r=".55" fill="white"/></pattern>
  <pattern id="dots" width="5" height="5" patternUnits="userSpaceOnUse"><circle cx="2.5" cy="2.5" r="1.4" fill="white"/></pattern>
  <filter id="soft" x="-30%" y="-60%" width="160%" height="220%"><feGaussianBlur stdDeviation="48"/></filter>
  <mask id="wave"><path d="M-100 590C140 290 350 680 600 470S920 250 1300 510" stroke="white" stroke-width="155" fill="none" filter="url(#soft)"/></mask>
  <radialGradient id="glow"><stop stop-color="white" stop-opacity=".4"/><stop offset="1" stop-color="white" stop-opacity="0"/></radialGradient>
  <mask id="halo"><ellipse cx="1020" cy="50" rx="530" ry="360" fill="url(#glow)"/></mask>
</defs>
<path d="M0 0H1200V700H0Z" fill="url(#fine)" opacity=".25"/>
<path d="M0 0H1200V700H0Z" fill="url(#dots)" mask="url(#wave)" opacity=".64"/>
<path d="M0 0H1200V700H0Z" fill="url(#dots)" mask="url(#halo)"/>
</svg>`;
writeFileSync(new URL('../public/welcome/assets/halftone-wave.svg', import.meta.url), svg);

// Original blue-on-white halftones. Circle radii carry the tone rather than
// translucent rectangles. The shared grid makes the footer and divider related,
// while separate assets keep the blue product and CTA framing unchanged.
const smoothstep = (low, high, value) => {
  const t = Math.max(0, Math.min(1, (value - low) / (high - low)));
  return t * t * (3 - 2 * t);
};
const noiseAt = (x, y) => {
  const value = Math.sin(x * 127.1 + y * 311.7) * 43758.5453;
  return value - Math.floor(value);
};
const softNoise = (x, y, scale) => {
  const sx = x / scale;
  const sy = y / scale;
  const ix = Math.floor(sx);
  const iy = Math.floor(sy);
  const fx = smoothstep(0, 1, sx - ix);
  const fy = smoothstep(0, 1, sy - iy);
  const top = noiseAt(ix, iy) * (1 - fx) + noiseAt(ix + 1, iy) * fx;
  const bottom = noiseAt(ix, iy + 1) * (1 - fx) + noiseAt(ix + 1, iy + 1) * fx;
  return top * (1 - fy) + bottom * fy;
};
const halftone = (width, height, toneAt, spacing = 4) => {
  const dotScale = spacing / 4;
  const dotPaths = Array.from({ length: 17 }, () => []);
  for (let y = spacing / 2; y < height; y += spacing) {
    for (let x = spacing / 2; x < width; x += spacing) {
      const radius = Math.sqrt(Math.max(0, Math.min(1, toneAt(x, y)))) * 1.72 * dotScale;
      const bin = Math.min(dotPaths.length - 1, Math.round(radius / (0.11 * dotScale)));
      if (bin > 1) dotPaths[bin].push(`M${x} ${y}h0`);
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}">
<path fill="white" d="M0 0H${width}V${height}H0Z"/>
<g fill="none" stroke="#315da8" stroke-linecap="round">
${dotPaths.map((paths, bin) => paths.length
    ? `<path stroke-width="${(bin * 0.22 * dotScale).toFixed(2)}" d="${paths.join('')}"/>`
    : '').join('\n')}
</g>
</svg>`;
};

const footer = halftone(1200, 390, (x, y) => {
  const grain = noiseAt(x, y);
  const cloud = softNoise(x, y, 72) * 0.65 + softNoise(x, y, 28) * 0.35;
  const farRidge = 105 + 19 * Math.sin(x / 130 + 1.2)
    + 15 * Math.sin(x / 53) + 6 * Math.sin(x / 18);
  const middleRidge = 195 + 27 * Math.sin(x / 114 - 0.5)
    + 24 * Math.sin(x / 62) + 7 * Math.sin(x / 14);
  const nearRidge = 269 + 33 * Math.sin(x / 170 + 2)
    + 17 * Math.sin(x / 72) + 8 * Math.sin(x / 23);
  const foregroundRidge = 357
    - 245 * Math.exp(-(((x + 150) / 420) ** 2))
    - 108 * Math.exp(-(((x - 1150) / 250) ** 2))
    + 8 * Math.sin(x / 65) + 5 * Math.sin(x / 23)
    + 2.3 * Math.sin(x / 9);
  const far = smoothstep(farRidge - 6, farRidge + 12, y);
  const middle = smoothstep(middleRidge - 5, middleRidge + 11, y);
  const near = smoothstep(nearRidge - 5, nearRidge + 10, y);
  const terrain = (far * 0.11 + middle * 0.25 + near * 0.26)
    * (0.85 + cloud * 0.30);
  const foreground = smoothstep(foregroundRidge - 5, foregroundRidge + 12, y)
    * (0.88 + grain * 0.08);
  // Uneven sparse mist is visible above and between the ranges. The lighter
  // diagonal folds keep distant terrain legible within the central valley.
  const mist = Math.exp(-(((y - farRidge + 15) / 66) ** 2))
    * smoothstep(8, 72, y) * (0.02 + grain ** 2 * 0.10);
  const fold = 1 - 0.23 * Math.exp(-(((y - 0.19 * x - 116) / 33) ** 2));
  return Math.max(terrain * fold, foreground) + mist;
});
writeFileSync(new URL('../public/welcome/assets/footer-halftone.svg', import.meta.url), footer);

// A 6px grid gives the short divider larger dots without increasing its height.
const divider = halftone(1200, 64, (x, y) => {
  const valley = Math.exp(-(((x - 570) / 235) ** 2));
  const wave = 0.87 + 0.13 * Math.sin(y / 14 + x / 165);
  return (0.82 - valley * 0.66) * wave
    * (0.9 + softNoise(x, y, 42) * 0.2);
}, 6);
writeFileSync(new URL('../public/welcome/assets/divider-halftone.svg', import.meta.url), divider);
