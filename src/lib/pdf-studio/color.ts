/**
 * HSV <-> RGB <-> HEX color math for the full-spectrum color wheel picker.
 *
 * Everything works on plain hex strings (#rrggbb) at the edges, HSV in the
 * middle: h = 0..360 (degrees), s = 0..1, v = 0..1.
 */

export interface Hsv {
  h: number;
  s: number;
  v: number;
}

export interface Rgb {
  r: number;
  g: number;
  b: number;
}

export function clamp(v: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, v));
}

/** "#fcba03" | "fcba03" | "#fca" -> { r: 252, g: 186, b: 3 } */
export function hexToRgb255(hex: string): Rgb {
  let h = hex.trim().replace(/^#/, "");
  if (h.length === 3) {
    h = h
      .split("")
      .map((c) => c + c)
      .join("");
  }
  const n = parseInt(h, 16);
  return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255 };
}

export function rgb255ToHex({ r, g, b }: Rgb): string {
  const to2 = (n: number) =>
    Math.round(clamp(n, 0, 255)).toString(16).padStart(2, "0");
  return `#${to2(r)}${to2(g)}${to2(b)}`;
}

export function hsvToRgb({ h, s, v }: Hsv): Rgb {
  const hh = ((h % 360) + 360) % 360;
  const c = v * s;
  const x = c * (1 - Math.abs(((hh / 60) % 2) - 1));
  const m = v - c;
  let r = 0;
  let g = 0;
  let b = 0;
  if (hh < 60) [r, g, b] = [c, x, 0];
  else if (hh < 120) [r, g, b] = [x, c, 0];
  else if (hh < 180) [r, g, b] = [0, c, x];
  else if (hh < 240) [r, g, b] = [0, x, c];
  else if (hh < 300) [r, g, b] = [x, 0, c];
  else [r, g, b] = [c, 0, x];
  return { r: (r + m) * 255, g: (g + m) * 255, b: (b + m) * 255 };
}

export function rgb255ToHsv({ r, g, b }: Rgb): Hsv {
  const rr = r / 255;
  const gg = g / 255;
  const bb = b / 255;
  const max = Math.max(rr, gg, bb);
  const min = Math.min(rr, gg, bb);
  const d = max - min;
  let h = 0;
  if (d !== 0) {
    if (max === rr) h = 60 * (((gg - bb) / d) % 6);
    else if (max === gg) h = 60 * ((bb - rr) / d + 2);
    else h = 60 * ((rr - gg) / d + 4);
  }
  if (h < 0) h += 360;
  const s = max === 0 ? 0 : d / max;
  return { h, s, v: max };
}

/** Mix a hex color toward white. amount=0 keeps the color, 1 is pure white. */
export function lightenHex(hex: string, amount: number): string {
  const { r, g, b } = hexToRgb255(hex);
  const t = clamp(amount, 0, 1);
  return rgb255ToHex({
    r: r + (255 - r) * t,
    g: g + (255 - g) * t,
    b: b + (255 - b) * t,
  });
}

export function hsvToHex(hsv: Hsv): string {
  return rgb255ToHex(hsvToRgb(hsv));
}

export function hexToHsv(hex: string): Hsv {
  return rgb255ToHsv(hexToRgb255(hex));
}

/**
 * Accepts user-typed hex-ish text ("fcba03", "#FCBA03", "fca", "#fca")
 * and returns the normalized "#rrggbb" form, or null when invalid.
 */
export function normalizeHexInput(raw: string): string | null {
  const t = raw.trim().replace(/^#/, "");
  if (!/^[0-9a-fA-F]{3}$|^[0-9a-fA-F]{6}$/.test(t)) return null;
  const full =
    t.length === 3
      ? t
          .split("")
          .map((c) => c + c)
          .join("")
      : t;
  return `#${full.toLowerCase()}`;
}
