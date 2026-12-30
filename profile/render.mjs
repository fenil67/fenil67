// Draws every card twice (light and dark) into profile/cards/ and writes README.md.
import { readFile, writeFile, mkdir, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import subsetFont from 'subset-font';
import * as simpleIcons from 'simple-icons';

const here = (p) => new URL(p, import.meta.url);
const config = JSON.parse(await readFile(here('config.json'), 'utf8'));
const LOOP = config.loopSeconds;
const palette = config.themes[config.theme];
if (!palette) throw new Error(`Unknown theme "${config.theme}". Pick one of: ${Object.keys(config.themes).join(', ')}`);

// ---------- helpers ----------
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const n = (v) => +v.toFixed(2);
const pct = (seconds) => `${n((seconds / LOOP) * 100)}%`;
const fmt = (v) => Number(v).toLocaleString('en-US');
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
function seeded(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const toRgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
const toHex = (rgb) => '#' + rgb.map((v) => Math.round(clamp(v, 0, 255)).toString(16).padStart(2, '0')).join('');
const mix = (a, b, t) => toHex(toRgb(a).map((v, i) => v + (toRgb(b)[i] - v) * t));
const luminance = (hex) => {
  const [r, g, b] = toRgb(hex).map((v) => ((v /= 255) <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const contrast = (a, b) => {
  const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p);
  return (x + 0.05) / (y + 0.05);
};
const FONT = 0.6; // JetBrains Mono: every letter is 0.6em wide
const textWidth = (s, size) => [...s].length * size * FONT;
function wrap(s, max) {
  const lines = [''];
  for (const word of s.split(' ')) {
    const next = lines.at(-1) ? `${lines.at(-1)} ${word}` : word;
    if (next.length > max && lines.at(-1)) lines.push(word);
    else lines[lines.length - 1] = next;
  }
  return lines;
}

const fontFiles = {
  400: await readFile(here('node_modules/@fontsource/jetbrains-mono/files/jetbrains-mono-latin-400-normal.woff2')),
  700: await readFile(here('node_modules/@fontsource/jetbrains-mono/files/jetbrains-mono-latin-700-normal.woff2')),
};

const HIDE = { pop: 'opacity:0;transform:scale(.2)', fade: 'opacity:0', drop: 'opacity:0;transform:translateY(-46px)', flip: 'opacity:0;transform:scaleX(0)', draw: 'transform:scaleY(0)' };
const SHOW = { pop: 'opacity:1;transform:none', fade: 'opacity:1', drop: 'opacity:1;transform:none', flip: 'opacity:1;transform:none', draw: 'transform:none' };
const LENGTH = { pop: 0.28, fade: 0.35, drop: 0.32, flip: 0.4, draw: 2 };

// One card. The resting state is always the finished picture; keyframes only hide things during the build.
class Card {
  constructor(width, height, theme, label) {
    Object.assign(this, { width, height, theme, label, c: palette[theme], body: [], css: new Map(), letters: { 400: new Set(), 700: new Set() } });
  }
  get accent() { return this.c.squares[3]; }
  add(...parts) { this.body.push(...parts); return this; }

  // Returns a class that makes an element appear at `at` seconds, hold, then clear at the end of the loop.
  anim(at, kind = 'pop') {
    const t = Math.round(at * 25) / 25;
    const name = `${kind}${Math.round(t * 100)}`;
    if (!this.css.has(name)) {
      const out = LOOP - 0.9 + (t / LOOP) * 0.5;
      const over = kind === 'pop' ? `${pct(t + 0.18)}{opacity:1;transform:scale(1.15)}` : '';
      this.css.set(name, `@keyframes ${name}{0%,${pct(t)}{${HIDE[kind]}}${over}${pct(t + LENGTH[kind])},${pct(out)}{${SHOW[kind]}}${pct(out + 0.3)},100%{${kind === 'draw' ? HIDE.draw : 'opacity:0'}}}.${name}{animation-name:${name}}`);
    }
    return `a ${name}`;
  }
  // Visible only for a moment (hidden in the finished picture).
  flash(from, to, peak) {
    const name = `f${Math.round(from * 100)}`;
    this.css.set(name, `@keyframes ${name}{0%,${pct(from)}{opacity:0}${pct((from + to) / 2)}{opacity:${peak}}${pct(to)},100%{opacity:0}}.${name}{opacity:0;animation-name:${name}}`);
    return `a ${name}`;
  }
  rect(x, y, size, fill, cls = '') {
    return `<rect x="${n(x)}" y="${n(y)}" width="${n(size)}" height="${n(size)}" rx="${n(size * 0.18)}" fill="${fill}"${cls ? ` class="${cls}"` : ''}/>`;
  }
  text(x, y, s, { size = 22, color = this.c.text, bold = false, anchor = 'start', cls = '' } = {}) {
    for (const ch of String(s)) this.letters[bold ? 700 : 400].add(ch);
    return `<text x="${n(x)}" y="${n(y)}" font-size="${n(size)}" fill="${color}"${bold ? ' font-weight="700"' : ''}${anchor !== 'start' ? ` text-anchor="${anchor}"` : ''}${cls ? ` class="${cls}"` : ''}>${esc(s)}</text>`;
  }
  heading(title, command, sample = false) {
    this.add(
      this.rect(36, 34, 14, this.accent),
      this.text(62, 48, title, { size: 22, bold: true }),
      this.text(62 + textWidth(title, 22) + 18, 48, command, { size: 17, color: this.c.muted }),
    );
    if (sample) {
      const w = textWidth('Sample data', 15) + 20;
      this.add(
        `<rect x="${this.width - 36 - w}" y="28" width="${w}" height="26" rx="6" fill="none" stroke="${this.c.muted}"/>`,
        this.text(this.width - 36 - w / 2, 46, 'Sample data', { size: 15, color: this.c.muted, anchor: 'middle' }),
      );
    }
  }
  async svg() {
    let faces = '';
    for (const weight of [400, 700]) {
      const letters = [...this.letters[weight]].join('');
      if (!letters) continue;
      const font = await subsetFont(fontFiles[weight], letters, { targetFormat: 'woff2' });
      faces += `@font-face{font-family:JBM;font-weight:${weight};src:url(data:font/woff2;base64,${font.toString('base64')}) format("woff2")}`;
    }
    const base = `text{font-family:JBM,ui-monospace,Menlo,Consolas,monospace;white-space:pre}.a{animation-duration:${LOOP}s;animation-iteration-count:infinite;animation-timing-function:ease-out;transform-box:fill-box;transform-origin:center}.top{transform-origin:top}`;
    const still = '@media (prefers-reduced-motion:reduce){.a{animation:none}}';
    return `<svg xmlns="http://www.w3.org/2000/svg" width="${this.width}" height="${this.height}" viewBox="0 0 ${this.width} ${this.height}" role="img" aria-label="${esc(this.label)}"><title>${esc(this.label)}</title><style>${faces}${base}${[...this.css.values()].join('')}${still}</style><rect x="1" y="1" width="${this.width - 2}" height="${this.height - 2}" rx="16" fill="${this.c.card}" stroke="${this.c.border}" stroke-width="2"/>${this.body.join('')}</svg>\n`;
  }
}

// ---------- icons ----------
const LINE_ICONS = {
  globe: '<circle cx="12" cy="12" r="9.5"/><path d="M2.5 12h19M12 2.5c3 3 4 6 4 9.5s-1 6.5-4 9.5c-3-3-4-6-4-9.5s1-6.5 4-9.5z"/>',
  chat: '<path d="M3 4h18v13H11l-5 4v-4H3z"/><path d="M8 9h8M8 12.5h5"/>',
  linkedin: '<rect x="2.5" y="2.5" width="19" height="19" rx="3"/><path d="M7.5 10.5v6M7.5 7v.1M11.5 16.5v-6M11.5 13c0-3.5 5-3.5 5 0v3.5"/>',
  square: '<rect x="4" y="4" width="16" height="16" rx="3"/>',
};
function icon(card, slug, x, y, size) {
  const found = simpleIcons['si' + slug[0].toUpperCase() + slug.slice(1)];
  const at = `transform="translate(${n(x)} ${n(y)}) scale(${n(size / 24)})"`;
  if (!found) return `<g ${at} fill="none" stroke="${card.accent}" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${LINE_ICONS[slug] ?? LINE_ICONS.square}</g>`;
  // Keep the brand colour unless it would vanish on the card.
  const brand = `#${found.hex}`;
  return `<path ${at} fill="${palette.plainLogos || contrast(brand, card.c.card) < 2.2 ? card.c.text : brand}" d="${found.path}"/>`;
}

// ---------- data ----------
function sampleData() {
  const rand = seeded(67);
  const days = [];
  const start = Date.UTC(2026, 0, 4);
  for (let i = 0; i < 53 * 7 - 3; i++) {
    const inStreak = i >= 201 && i < 219;
    const level = inStreak ? 1 + Math.floor(rand() * 4) : rand() < 0.5 ? 0 : 1 + Math.floor(rand() ** 1.7 * 4);
    days.push({ date: new Date(start + i * 864e5).toISOString().slice(0, 10), week: Math.floor(i / 7), weekday: i % 7, count: level * 2, level });
  }
  return {
    stats: { commits: 420, prs: 24, issues: 9, stars: 12, repos: 10 },
    languages: { TypeScript: 46, Python: 31, JavaScript: 15, CSS: 5, HTML: 3 },
    total: days.reduce((s, d) => s + d.count, 0),
    days,
  };
}
const dataFile = here('data/github.json');
const isSample = !existsSync(dataFile);
const data = isSample ? sampleData() : JSON.parse(await readFile(dataFile, 'utf8'));

function streaks(days) {
  const runs = [];
  let run = [];
  for (const d of days) {
    if (d.count > 0) run.push(d);
    else {
      if (run.length) runs.push(run);
      run = [];
    }
  }
  if (run.length) runs.push(run);
  const longest = runs.reduce((best, r) => (r.length > best.length ? r : best), []);
  // Today not having a contribution yet doesn't end the streak.
  const last = runs.at(-1);
  const current = last && days.indexOf(last.at(-1)) >= days.length - 2 ? last : [];
  return { longest, current };
}

// ---------- portrait: a grid of brightness values (config.avatar.grid squares per side), null where the background is ----------
async function portrait() {
  const { file, crop } = config.avatar;
  // The median step removes tiny highlights (shiny hair) that turn into speckles when the photo shrinks.
  const cropped = await sharp(fileURLToPath(here(file)))
    .extract({ left: crop.left, top: crop.top, width: crop.size, height: crop.size })
    .ensureAlpha()
    .median(3)
    .png()
    .toBuffer();
  const { data: px, info } = await sharp(cropped).resize(SIZE, SIZE, { kernel: 'cubic' }).raw().toBuffer({ resolveWithObject: true });
  const cells = [];
  for (let i = 0; i < SIZE * SIZE; i++) {
    const [r, g, b, a] = px.subarray(i * info.channels, i * info.channels + 4);
    const lum = 0.299 * r + 0.587 * g + 0.114 * b;
    cells.push(a < 128 || lum > 247 ? null : lum);
  }
  // Even out the lighting: work in log brightness and take away part of the local average,
  // so features in shadow (eyes, brows, beard) stay as clear as the sunlit side.
  const { evenLight = 0.6 } = config.avatar;
  const spread = ((config.avatar.spread ?? 4.5) * SIZE) / 40;
  const log = cells.map((v) => (v === null ? null : Math.log(v + 12)));
  const flat = log.map((v, i) => {
    if (v === null) return null;
    let sum = 0;
    let weight = 0;
    log.forEach((other, j) => {
      if (other === null) return;
      const d2 = ((i % SIZE) - (j % SIZE)) ** 2 + (Math.floor(i / SIZE) - Math.floor(j / SIZE)) ** 2;
      const w = Math.exp(-d2 / (2 * spread * spread));
      sum += other * w;
      weight += w;
    });
    return v - (evenLight * sum) / weight;
  });
  const sorted = flat.filter((v) => v !== null).sort((x, y) => x - y);
  const lo = sorted[Math.floor(sorted.length * 0.03)];
  // Headroom keeps skin out of the very brightest shade, so the face has depth.
  const top = sorted[Math.floor(sorted.length * 0.97)];
  const hi = top + (top - lo) * (config.avatar.headroom ?? 0);
  return flat.map((v) => (v === null ? null : clamp((v - lo) / (hi - lo), 0, 1)));
}
const SIZE = config.avatar.grid ?? 60;
const face = await portrait();

// ---------- 5x7 pixel font ----------
const GLYPHS = {
  A: '01110 10001 10001 11111 10001 10001 10001', B: '11110 10001 10001 11110 10001 10001 11110', C: '01111 10000 10000 10000 10000 10000 01111',
  D: '11110 10001 10001 10001 10001 10001 11110', E: '11111 10000 10000 11110 10000 10000 11111', F: '11111 10000 10000 11110 10000 10000 10000',
  G: '01111 10000 10000 10011 10001 10001 01111', H: '10001 10001 10001 11111 10001 10001 10001', I: '11111 00100 00100 00100 00100 00100 11111',
  J: '00111 00010 00010 00010 00010 10010 01100', K: '10001 10010 10100 11000 10100 10010 10001', L: '10000 10000 10000 10000 10000 10000 11111',
  M: '10001 11011 10101 10101 10001 10001 10001', N: '10001 11001 11001 10101 10011 10011 10001', O: '01110 10001 10001 10001 10001 10001 01110',
  P: '11110 10001 10001 11110 10000 10000 10000', Q: '01110 10001 10001 10001 10101 10010 01101', R: '11110 10001 10001 11110 10100 10010 10001',
  S: '01111 10000 10000 01110 00001 00001 11110', T: '11111 00100 00100 00100 00100 00100 00100', U: '10001 10001 10001 10001 10001 10001 01110',
  V: '10001 10001 10001 10001 10001 01010 00100', W: '10001 10001 10001 10101 10101 11011 10001', X: '10001 10001 01010 00100 01010 10001 10001',
  Y: '10001 10001 01010 00100 00100 00100 00100', Z: '11111 00001 00010 00100 01000 10000 11111',
};

// ---------- cards ----------
function header(theme) {
  const card = new Card(1280, 420, theme, `${config.name}. ${config.role} ${config.location}`);
  const { c } = card;
  const dark = theme === 'dark';
  const rand = seeded(5);
  const [s0, s1, s2, s3, s4] = c.squares;
  // Seven shades from dim to strong.
  const shades = dark
    ? [mix(s0, s1, 0.55), mix(s1, s2, 0.1), mix(s1, s2, 0.75), mix(s2, s3, 0.55), mix(s3, s4, 0.25), mix(s3, s4, 0.95), mix(s4, '#FFFFFF', 0.45)]
    : [mix(s1, c.card, 0.15), mix(s1, s2, 0.55), s2, mix(s2, s3, 0.6), mix(s3, s4, 0.2), s4, mix(s4, '#000000', 0.5)];
  // The squares are small, so each path holds every square that shares a shade and a start time.
  const pitch = 360 / SIZE;
  const side = n(pitch * 0.84);
  const paths = new Map();
  face.forEach((v, i) => {
    const x = i % SIZE;
    const y = Math.floor(i / SIZE);
    // Bright skin is strongest on dark cards; dark hair is strongest on light cards.
    const fill = v === null ? s0 : shades[clamp(Math.floor((dark ? v : 1 - v) * 7), 0, 6)];
    const at = v === null ? null : Math.round((0.2 + ((x + y) / SIZE) * 0.96 + rand() * 0.7) * 12.5) / 12.5;
    const key = `${fill} ${at}`;
    if (!paths.has(key)) paths.set(key, { fill, at, d: '' });
    paths.get(key).d += `M${n(48 + x * pitch)} ${n(30 + y * pitch)}h${side}v${side}h-${side}z`;
  });
  for (const { fill, at, d } of paths.values()) card.add(`<path fill="${fill}"${at === null ? '' : ` class="${card.anim(at, 'fade')}"`} d="${d}"/>`);

  const letters = [...config.name.toUpperCase()].filter((l) => GLYPHS[l]);
  const cols = letters.length * 6 - 1 + 4;
  const cell = Math.min(776 / cols, 24);
  const size = cell * 0.86;
  const gx = 456;
  const gy = 56;
  const on = [];
  letters.forEach((l, i) => GLYPHS[l].split(' ').forEach((row, r) => [...row].forEach((bit, k) => bit === '1' && on.push([2 + i * 6 + k, 1 + r]))));
  for (let x = 0; x < cols; x++) {
    for (let y = 0; y < 9; y++) card.add(card.rect(gx + x * cell, gy + y * cell, size, s0));
    // Start noise: a random contribution graph that fades out column by column.
    const noise = [];
    for (let y = 0; y < 9; y++) if (rand() < 0.45) noise.push(card.rect(gx + x * cell, gy + y * cell, size, c.squares[1 + Math.floor(rand() ** 1.6 * 3)]));
    const out = 1 + x * 0.05;
    card.css.set(`n${x}`, `@keyframes n${x}{0%,${pct(out)}{opacity:1}${pct(out + 0.3)},${pct(LOOP - 0.3)}{opacity:0}100%{opacity:1}}.n${x}{opacity:0;animation-name:n${x}}`);
    card.add(`<g class="a n${x}">${noise.join('')}</g>`);
  }
  for (const [x, y] of on) card.add(card.rect(gx + x * cell, gy + y * cell, size, dark ? mix(s3, s4, 0.2) : s3, card.anim(1.1 + x * 0.05 + (y % 3) * 0.04)));
  // A soft light sweeps across the name.
  for (const start of [3.6, 7.6]) {
    for (let x = 0; x < cols; x++) {
      const lit = on.filter(([col]) => col === x).map(([, y]) => card.rect(gx + x * cell, gy + y * cell, size, '#FFFFFF'));
      if (lit.length) card.add(`<g class="${card.flash(start + x * 0.035, start + x * 0.035 + 0.5, 0.55)}">${lit.join('')}</g>`);
    }
  }
  const below = gy + 9 * cell;
  card.add(card.text(gx, below + 52, config.role, { size: Math.min(26, 776 / ([...config.role].length * FONT)), bold: true, cls: card.anim(2.7, 'fade') }));
  card.add(`<g class="${card.anim(3, 'fade')}">${card.rect(gx, below + 80, 14, card.accent)}${card.text(gx + 26, below + 94, config.location, { size: 20, color: c.muted })}</g>`);
  return card;
}

function about(theme) {
  const rows = config.about;
  const gap = 46;
  const top = 104;
  const card = new Card(1280, top + (rows.length - 1) * gap + 44, theme, `About: ${rows.map((r) => `${r.message} (${r.date})`).join('; ')}`);
  card.heading('about', 'git log --graph');
  const lx = 56;
  card.add(`<rect x="${lx - 1.5}" y="${top}" width="3" height="${(rows.length - 1) * gap}" fill="${card.accent}" class="${card.anim(0.4, 'draw')} top"/>`);
  rows.forEach((row, i) => {
    const y = top + i * gap;
    const at = 0.4 + i * 0.36;
    const hash = createHash('sha1').update(row.message).digest('hex').slice(0, 7);
    card.add(
      i === 0
        ? `<rect x="${lx - 9}" y="${y - 9}" width="18" height="18" rx="4" fill="${card.c.card}" stroke="${card.accent}" stroke-width="3" class="${card.anim(at)}"/>`
        : card.rect(lx - 9, y - 9, 18, card.accent, card.anim(at)),
    );
    let x = 88;
    const parts = [card.text(x, y + 7, hash, { size: 21, color: card.c.muted })];
    x += textWidth(hash, 21) + 14;
    if (i === 0) {
      const head = '(HEAD -> main)';
      parts.push(card.text(x, y + 7, head, { size: 21, color: theme === 'dark' ? card.c.squares[4] : card.accent, bold: true }));
      x += textWidth(head, 21) + 14;
    }
    parts.push(card.text(x, y + 7, row.message, { size: 21 }), card.text(1240, y + 7, row.date, { size: 18, color: card.c.muted, anchor: 'end' }));
    card.add(`<g class="${card.anim(at + 0.1, 'fade')}">${parts.join('')}</g>`);
  });
  return card;
}

function stack(theme) {
  const tools = config.stack;
  const tw = 138;
  const gap = 14.8;
  const th = 132;
  const card = new Card(1280, 80 + Math.ceil(tools.length / 8) * (th + gap) + 20, theme, `Stack: ${tools.map((t) => t.name).join(', ')}`);
  card.heading('stack', `ls ~/stack | wc -l  ${tools.length}`);
  tools.forEach((tool, i) => {
    const x = 36 + (i % 8) * (tw + gap);
    const y = 80 + Math.floor(i / 8) * (th + gap);
    card.add(`<g class="${card.anim(0.3 + i * 0.14, 'flip')}"><rect x="${n(x)}" y="${n(y)}" width="${tw}" height="${th}" rx="12" fill="${mix(card.c.card, card.c.squares[0], 0.75)}" stroke="${card.c.border}" stroke-width="1.5"/>${icon(card, tool.icon, x + tw / 2 - 24, y + 24, 48)}${card.text(x + tw / 2, y + 108, tool.name, { size: 18, bold: true, anchor: 'middle' })}</g>`);
  });
  return card;
}

function stats(theme) {
  const items = [['commits', 'commits'], ['PRs', 'prs'], ['issues', 'issues'], ['stars', 'stars'], ['repos', 'repos']];
  const card = new Card(630, 430, theme, `GitHub stats${isSample ? ' (sample data)' : ''}: ${items.map(([l, k]) => `${data.stats[k]} ${l}`).join(', ')}`);
  card.heading('stats', 'gh api user', isSample);
  const max = Math.max(1, ...items.map(([, k]) => data.stats[k]));
  const block = 24;
  const step = 27;
  const base = 372;
  items.forEach(([label, key], i) => {
    const value = data.stats[key];
    // Log scale, so small numbers still show.
    const levels = value === 0 ? 0 : clamp(Math.round((Math.log10(value + 1) / Math.log10(max + 1)) * 9), 1, 9);
    const cx = 36 + 55.8 + i * 111.6;
    const left = cx - (block + step) / 2;
    if (!levels) card.add(card.rect(left, base - block, block, card.c.squares[0]), card.rect(left + step, base - block, block, card.c.squares[0]));
    for (let l = 0; l < levels; l++) {
      for (let k = 0; k < 2; k++) {
        const shade = card.c.squares[clamp(1 + Math.floor((l / 9) * 4), 1, 4)];
        card.add(card.rect(left + k * step, base - block - l * step, block, shade, card.anim(0.3 + i * 0.22 + l * 0.12 + k * 0.05, 'drop')));
      }
    }
    card.add(card.text(cx, base - Math.max(levels, 1) * step - 10, fmt(value), { size: 23, bold: true, anchor: 'middle', cls: card.anim(0.6 + i * 0.22 + levels * 0.12, 'fade') }));
    card.add(card.text(cx, base + 28, label, { size: 18, color: card.c.muted, anchor: 'middle' }));
  });
  return card;
}

function languages(theme) {
  const sorted = Object.entries(data.languages).sort((a, b) => b[1] - a[1]);
  const total = sorted.reduce((s, [, v]) => s + v, 0);
  const top = sorted.slice(0, 5);
  const rest = sorted.slice(5).reduce((s, [, v]) => s + v, 0);
  if (rest) top.push(['Other', rest]);
  // Largest remainder, so the squares always add up to 100.
  const shares = top.map(([name, v]) => ({ name, exact: (v / total) * 100, count: Math.floor((v / total) * 100) }));
  let left = shares.length ? 100 - shares.reduce((s, x) => s + x.count, 0) : 0;
  for (const s of [...shares].sort((a, b) => (b.exact % 1) - (a.exact % 1))) if (left-- > 0) s.count++;
  const card = new Card(630, 430, theme, `Languages${isSample ? ' (sample data)' : ''}: ${shares.map((s) => `${s.name} ${s.count || '<1'}%`).join(', ') || 'none yet'}`);
  card.heading('languages', '1 square = 1%', isSample);
  const [, s1, s2, s3, s4] = card.c.squares;
  const tones = card.c.languages ?? (theme === 'dark' ? [s3, mix(s4, '#FFFFFF', 0.55), s2, s4, s1, card.c.muted] : [s3, mix(s4, '#000000', 0.5), s2, s4, s1, card.c.muted]);
  const squares = shares.flatMap((s, i) => Array(s.count).fill(tones[i]));
  for (let k = 0; k < 100; k++) {
    const x = 36 + (k % 10) * 31;
    const y = 84 + Math.floor(k / 10) * 31;
    card.add(card.rect(x, y, 27, card.c.squares[0]));
    if (squares[k]) card.add(card.rect(x, y, 27, squares[k], card.anim(0.3 + k * 0.032)));
  }
  let seen = 0;
  shares.forEach((s, i) => {
    const y = 100 + i * 50;
    card.add(`<g class="${card.anim(0.4 + seen * 0.032, 'fade')}">${card.rect(372, y, 18, tones[i])}${card.text(400, y + 16, s.name, { size: 18 })}${card.text(594, y + 16, s.count ? `${s.count}%` : '<1%', { size: 18, bold: true, anchor: 'end' })}</g>`);
    seen += s.count;
  });
  return card;
}

function streak(theme) {
  const { longest, current } = streaks(data.days);
  const date = (d, options) => new Date(`${d}T00:00:00Z`).toLocaleDateString('en-US', { ...options, timeZone: 'UTC' });
  const day = (d) => date(d.date, { month: 'short', day: 'numeric' });
  const range = (r) => (!r.length ? 'none right now' : r.length === 1 ? day(r[0]) : `${day(r[0])} - ${day(r.at(-1))}`);
  const length = (r) => `${r.length} day${r.length === 1 ? '' : 's'}`;
  const card = new Card(1280, 290, theme, `Contributions${isSample ? ' (sample data)' : ''}: ${fmt(data.total)} in the last year, current streak ${length(current)}, longest streak ${length(longest)} (${range(longest)})`);
  card.heading('streak', 'git log --since="1 year ago"', isSample);
  const pitch = 17;
  const size = 14;
  const oy = 116;
  const order = new Map(longest.map((d, i) => [d.date, i]));
  const step = Math.min(0.12, 4 / Math.max(1, longest.length));
  const bright = theme === 'dark' ? card.c.squares[4] : card.c.squares[3];
  let lastMonth = null;
  let lastLabel = -9;
  for (const [w, list] of Map.groupBy(data.days, (d) => d.week)) {
    const x = 36 + w * pitch;
    const month = date(list[0].date, { month: 'short' });
    if (month !== lastMonth && w - lastLabel > 2 && w < 51) {
      card.add(card.text(x, oy - 12, month, { size: 14, color: card.c.muted }));
      lastLabel = w;
    }
    lastMonth = month;
    card.add(...list.map((d) => card.rect(x, oy + d.weekday * pitch, size, card.c.squares[0])));
    // Days outside the longest streak are toned down so the streak stands out.
    const lit = list.filter((d) => d.level > 0).map((d) => card.rect(x, oy + d.weekday * pitch, size, mix(card.c.squares[d.level], card.c.card, 0.35)));
    if (lit.length) card.add(`<g class="${card.anim(0.2 + w * 0.03, 'fade')}">${lit.join('')}</g>`);
    for (const d of list) if (order.has(d.date)) card.add(card.rect(x - 1, oy + d.weekday * pitch - 1, size + 2, bright, card.anim(2.2 + order.get(d.date) * step)));
  }
  const rows = [[fmt(data.total), 'contributions', 'last 12 months'], [length(current), 'current streak', range(current)], [length(longest), 'longest streak', range(longest)]];
  rows.forEach(([big, label, note], i) => {
    const y = 114 + i * 60;
    card.add(`<g class="${card.anim(0.8 + i * 0.5, 'fade')}">${card.text(972, y, big, { size: 26, bold: true, color: i === 2 ? bright : card.c.text })}${card.text(972, y + 22, `${label}, ${note}`, { size: 14, color: card.c.muted })}</g>`);
  });
  return card;
}

function projectsHeading(theme) {
  const card = new Card(1280, 82, theme, 'Projects');
  card.heading('projects', 'ls ~/repos');
  for (let i = 0; i < 16; i++) card.add(card.rect(1244 - (16 - i) * 22 + 6, 33, 16, card.c.squares[1 + Math.floor(i / 4)], card.anim(0.3 + i * 0.08)));
  return card;
}

function project(p, i, theme) {
  const card = new Card(630, 250, theme, `${p.name}: ${p.description} ${p.language}. ${p.tags.join(', ')}`);
  const at = 0.3 + i * 0.25;
  card.add(card.rect(36, 36, 16, card.accent, card.anim(at)), card.text(66, 52, p.name, { size: 25, bold: true, cls: card.anim(at + 0.15, 'fade') }));
  // A corner of squares, different for each project.
  const rand = seeded(parseInt(createHash('sha1').update(p.name).digest('hex').slice(0, 8), 16));
  for (let x = 0; x < 5; x++) for (let y = 0; y < 2; y++) card.add(card.rect(503 + x * 19, 28 + y * 19, 15, card.c.squares[Math.floor(rand() * 5)], card.anim(at + 0.3 + (x + y) * 0.09)));
  wrap(p.description, 46).forEach((line, l) => card.add(card.text(36, 104 + l * 30, line, { size: 20, color: card.c.muted, cls: card.anim(at + 0.5 + l * 0.18, 'fade') })));
  const dot = card.c.squares[{ Python: 2, TypeScript: 3, JavaScript: 4 }[p.language] ?? 2];
  card.add(`<g class="${card.anim(at + 1.1, 'fade')}">${card.rect(36, 200, 16, dot)}${card.text(62, 214, p.language, { size: 18 })}</g>`);
  let x = 594;
  [...p.tags].reverse().forEach((tag, t) => {
    const w = textWidth(tag, 16) + 22;
    x -= w;
    card.add(`<g class="${card.anim(at + 1.7 - t * 0.15)}"><rect x="${n(x)}" y="193" width="${n(w)}" height="30" rx="7" fill="${card.c.squares[0]}" stroke="${card.c.border}"/>${card.text(x + w / 2, 213, tag, { size: 16, anchor: 'middle' })}</g>`);
    x -= 10;
  });
  return card;
}

// Buttons share the row: four at 23%, three at 32%, two at 49%.
const LINK = { 1: [630, '49%'], 2: [630, '49%'], 3: [410, '32%'] }[config.links.length] ?? [294, '23%'];
function link(l, i, theme) {
  const card = new Card(LINK[0], 88, theme, l.name);
  const size = 23;
  const x = (LINK[0] - 44 - textWidth(l.name, size)) / 2;
  card.add(`<g class="${card.anim(0.3 + i * 0.25)}">${icon(card, l.icon, x, 29, 30)}</g>`, card.text(x + 44, 52, l.name, { size, bold: true, cls: card.anim(0.5 + i * 0.25, 'fade') }));
  return card;
}

function footer(theme) {
  const card = new Card(1280, 136, theme, 'git push origin main. Everything up-to-date');
  card.add(card.text(36, 54, '$', { size: 23, bold: true, color: card.accent }));
  [...'git push origin main'].forEach((ch, i) => ch !== ' ' && card.add(card.text(64 + i * 23 * FONT, 54, ch, { size: 23, bold: true, cls: card.anim(0.2 + i * 0.05, 'fade') })));
  for (let i = 0; i < 55; i++) {
    card.add(card.rect(36 + i * 22, 84, 18, card.c.squares[0]), card.rect(36 + i * 22, 84, 18, card.c.squares[1 + Math.floor((i / 55) * 4)], card.anim(1.4 + i * 0.04)));
  }
  card.add(card.text(1244, 54, 'Everything up-to-date', { size: 21, color: card.c.muted, anchor: 'end', cls: card.anim(3.9, 'fade') }));
  return card;
}

// ---------- write everything ----------
const cards = [
  ['header', header],
  ['about', about],
  ['stack', stack],
  ['stats', stats],
  ['languages', languages],
  ['streak', streak],
  ['projects', projectsHeading],
  ...config.projects.map((p, i) => [`project-${i + 1}`, (t) => project(p, i, t)]),
  ...config.links.map((l, i) => [`link-${i + 1}`, (t) => link(l, i, t)]),
  ['footer', footer],
];
await rm(here('cards/'), { recursive: true, force: true });
await mkdir(here('cards/'), { recursive: true });
const labels = {};
for (const [name, draw] of cards) {
  for (const theme of ['light', 'dark']) {
    const card = draw(theme);
    labels[name] = card.label;
    await writeFile(here(`cards/${name}-${theme}.svg`), await card.svg());
  }
}

const picture = (name, width) =>
  `<picture><source media="(prefers-color-scheme: dark)" srcset="profile/cards/${name}-dark.svg"><source media="(prefers-color-scheme: light)" srcset="profile/cards/${name}-light.svg"><img src="profile/cards/${name}-dark.svg" width="${width}" alt="${esc(labels[name])}"></picture>`;
const linked = (url, name, width) => `<a href="${esc(url)}">${picture(name, width)}</a>`;
const block = (...items) => `<p align="center">\n${items.join('\n')}\n</p>`;
const pairs = [];
for (let i = 0; i < config.projects.length; i += 2) {
  pairs.push(block(...config.projects.slice(i, i + 2).map((p, k) => linked(p.url, `project-${i + k + 1}`, '49%'))));
}

const readme = [
  '<!-- Generated by profile/render.mjs. Edit profile/config.json instead of this file. -->',
  block(picture('header', '100%')),
  block(picture('about', '100%')),
  block(picture('stack', '100%')),
  block(picture('stats', '49%'), picture('languages', '49%')),
  block(picture('streak', '100%')),
  block(picture('projects', '100%')),
  ...pairs,
  block(...config.links.map((l, i) => linked(l.url, `link-${i + 1}`, LINK[1]))),
  block(picture('footer', '100%')),
].join('\n\n');
await writeFile(here('../README.md'), `${readme}\n`);
console.log(`Drew ${cards.length * 2} cards${isSample ? ' with sample data' : ''}.`);
