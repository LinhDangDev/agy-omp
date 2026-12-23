import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, extname, join } from "node:path";
import { deflateSync } from "node:zlib";

export type SupportedImageMime = "image/png" | "image/jpeg" | "image/gif" | "image/webp";

export interface AttachedImage {
  id: string;
  name: string;
  mimeType: SupportedImageMime;
  data: string;
  size: number;
  width?: number;
  height?: number;
  blobId: string;
  path?: string;
}

export interface PastedTextChip {
  n: number;
  token: string;
  content: string;
  lineCount: number;
  charCount: number;
}

export type ClipboardReadResult =
  | {
      kind: "image";
      bytes: Uint8Array;
      mimeType: SupportedImageMime;
      width?: number;
      height?: number;
      name?: string;
      path?: string;
    }
  | { kind: "files"; paths: string[] }
  | { kind: "text"; text: string }
  | { kind: "empty" };

export const LARGE_PASTE_LINES = 10;
export const LARGE_PASTE_CHARS = 1000;
export const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const MAX_DIB_DIMENSION = 8192;
const IMAGE_EXT_RE = /\.(?:png|jpe?g|gif|webp|bmp)$/i;

// ---- Pure-TS image format detection, metadata & BMP/DIB -> PNG conversion ----

export function sniffImageMime(bytes: Uint8Array): SupportedImageMime | "image/bmp" | null {
  if (bytes.length >= 8) {
    // PNG: 89 50 4E 47 0D 0A 1A 0A
    if (
      bytes[0] === 0x89 &&
      bytes[1] === 0x50 &&
      bytes[2] === 0x4e &&
      bytes[3] === 0x47 &&
      bytes[4] === 0x0d &&
      bytes[5] === 0x0a &&
      bytes[6] === 0x1a &&
      bytes[7] === 0x0a
    ) {
      return "image/png";
    }
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  if (
    bytes.length >= 6 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  ) {
    return "image/gif";
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return "image/webp";
  }
  if (bytes.length >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) {
    return "image/bmp";
  }
  return null;
}

export function getImageDimensions(
  bytes: Uint8Array,
  mimeType: string,
): { width: number; height: number } | undefined {
  if (mimeType === "image/png" && bytes.length >= 24) {
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const w = dv.getUint32(16, false);
    const h = dv.getUint32(20, false);
    if (w > 0 && h > 0) return { width: w, height: h };
  }

  if (mimeType === "image/gif" && bytes.length >= 10) {
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const w = dv.getUint16(6, true);
    const h = dv.getUint16(8, true);
    if (w > 0 && h > 0) return { width: w, height: h };
  }

  if (mimeType === "image/webp" && bytes.length >= 30) {
    const tag = String.fromCharCode(bytes[12]!, bytes[13]!, bytes[14]!, bytes[15]!);
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (tag === "VP8 " && bytes.length >= 30) {
      const w = dv.getUint16(26, true) & 0x3fff;
      const h = dv.getUint16(28, true) & 0x3fff;
      if (w > 0 && h > 0) return { width: w, height: h };
    } else if (tag === "VP8L" && bytes.length >= 25) {
      const bits = dv.getUint32(21, true);
      const w = (bits & 0x3fff) + 1;
      const h = ((bits >> 14) & 0x3fff) + 1;
      if (w > 0 && h > 0) return { width: w, height: h };
    } else if (tag === "VP8X" && bytes.length >= 30) {
      const w = 1 + (bytes[24]! | (bytes[25]! << 8) | (bytes[26]! << 16));
      const h = 1 + (bytes[27]! | (bytes[28]! << 8) | (bytes[29]! << 16));
      if (w > 0 && h > 0) return { width: w, height: h };
    }
  }

  if (mimeType === "image/jpeg" && bytes.length >= 4) {
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let offset = 2;
    while (offset + 4 <= bytes.length) {
      if (bytes[offset] !== 0xff) {
        offset++;
        continue;
      }
      while (offset < bytes.length && bytes[offset] === 0xff) offset++;
      if (offset >= bytes.length) break;
      const marker = bytes[offset]!;
      offset++;
      if (marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd9)) {
        continue;
      }
      if (offset + 2 > bytes.length) break;
      const segLen = dv.getUint16(offset, false);
      if (segLen < 2 || offset + segLen > bytes.length) break;

      const isSof =
        marker >= 0xc0 &&
        marker <= 0xcf &&
        marker !== 0xc4 &&
        marker !== 0xc8 &&
        marker !== 0xcc;
      if (isSof && segLen >= 7) {
        const h = dv.getUint16(offset + 3, false);
        const w = dv.getUint16(offset + 5, false);
        if (w > 0 && h > 0) return { width: w, height: h };
        break;
      }
      offset += segLen;
    }
  }

  return undefined;
}

/**
 * Converts a Windows CF_DIB / CF_DIBV5 buffer (24-bit BGR or 32-bit BGRA/bitfields)
 * into a standard RGBA PNG buffer.
 */
export function dibToPng(dib: Uint8Array, pixelOffsetHint?: number): Uint8Array | null {
  if (dib.length < 40) return null;
  const dv = new DataView(dib.buffer, dib.byteOffset, dib.byteLength);

  const biSize = dv.getUint32(0, true);
  if (biSize < 40 || biSize > dib.length) return null;

  const width = dv.getInt32(4, true);
  const rawHeight = dv.getInt32(8, true);
  const planes = dv.getUint16(12, true);
  const bpp = dv.getUint16(14, true);
  const compression = dv.getUint32(16, true);
  const clrUsed = dv.getUint32(32, true);

  if (planes !== 1) return null;
  if (bpp !== 24 && bpp !== 32) return null;
  if (compression !== 0 && compression !== 3) return null;

  const topDown = rawHeight < 0;
  const height = Math.abs(rawHeight);
  if (width <= 0 || height <= 0 || width > MAX_DIB_DIMENSION || height > MAX_DIB_DIMENSION) {
    return null;
  }
  if (width * height > 32_000_000) return null;

  let rMask = 0x00ff0000;
  let gMask = 0x0000ff00;
  let bMask = 0x000000ff;
  let aMask = 0xff000000;
  let hasAlphaMask = bpp === 32 && compression === 0;
  let extraMaskBytes = 0;

  if (compression === 3) {
    // BI_BITFIELDS: 40-byte BITMAPINFOHEADER stores 3 DWORD masks immediately after header;
    // BITMAPV4HEADER (108) / BITMAPV5HEADER (124) stores RGBA masks inside header at offsets 40..55.
    if (biSize === 40) {
      if (dib.length < 52) return null;
      rMask = dv.getUint32(40, true);
      gMask = dv.getUint32(44, true);
      bMask = dv.getUint32(48, true);
      aMask = 0;
      hasAlphaMask = false;
      extraMaskBytes = 12;
    } else if (biSize >= 56) {
      rMask = dv.getUint32(40, true);
      gMask = dv.getUint32(44, true);
      bMask = dv.getUint32(48, true);
      aMask = dv.getUint32(52, true);
      hasAlphaMask = aMask !== 0;
    } else {
      return null;
    }
  }

  const colorTableBytes = clrUsed > 0 ? clrUsed * 4 : 0;
  const computedOffset = biSize + extraMaskBytes + colorTableBytes;
  const pixelOffset =
    pixelOffsetHint !== undefined && pixelOffsetHint >= computedOffset && pixelOffsetHint < dib.length
      ? pixelOffsetHint
      : computedOffset;

  const rowStride = Math.floor((width * bpp + 31) / 32) * 4;
  if (pixelOffset + rowStride * height > dib.length) return null;

  const rShift = countTrailingZeros(rMask);
  const gShift = countTrailingZeros(gMask);
  const bShift = countTrailingZeros(bMask);
  const aShift = countTrailingZeros(aMask);
  const rMax = rMask ? rMask >>> rShift : 255;
  const gMax = gMask ? gMask >>> gShift : 255;
  const bMax = bMask ? bMask >>> bShift : 255;
  const aMax = aMask ? aMask >>> aShift : 255;

  // Each PNG scanline: 1 filter byte (0 = None) + width * 4 RGBA bytes
  const rawPngRows = new Uint8Array(height * (1 + width * 4));
  let anyNonZeroAlpha = false;

  for (let y = 0; y < height; y++) {
    const srcY = topDown ? y : height - 1 - y;
    const srcRow = pixelOffset + srcY * rowStride;
    const dstRow = y * (1 + width * 4);
    rawPngRows[dstRow] = 0;

    if (bpp === 24) {
      for (let x = 0; x < width; x++) {
        const si = srcRow + x * 3;
        const di = dstRow + 1 + x * 4;
        rawPngRows[di] = dib[si + 2]!;
        rawPngRows[di + 1] = dib[si + 1]!;
        rawPngRows[di + 2] = dib[si]!;
        rawPngRows[di + 3] = 255;
      }
      anyNonZeroAlpha = true;
    } else if (compression === 0) {
      for (let x = 0; x < width; x++) {
        const si = srcRow + x * 4;
        const di = dstRow + 1 + x * 4;
        const a = dib[si + 3]!;
        if (a !== 0) anyNonZeroAlpha = true;
        rawPngRows[di] = dib[si + 2]!;
        rawPngRows[di + 1] = dib[si + 1]!;
        rawPngRows[di + 2] = dib[si]!;
        rawPngRows[di + 3] = a;
      }
    } else {
      for (let x = 0; x < width; x++) {
        const px = dv.getUint32(srcRow + x * 4, true);
        const di = dstRow + 1 + x * 4;
        rawPngRows[di] = scaleMaskedChannel(px, rMask, rShift, rMax);
        rawPngRows[di + 1] = scaleMaskedChannel(px, gMask, gShift, gMax);
        rawPngRows[di + 2] = scaleMaskedChannel(px, bMask, bShift, bMax);
        if (hasAlphaMask) {
          const a = scaleMaskedChannel(px, aMask, aShift, aMax);
          if (a !== 0) anyNonZeroAlpha = true;
          rawPngRows[di + 3] = a;
        } else {
          rawPngRows[di + 3] = 255;
          anyNonZeroAlpha = true;
        }
      }
    }
  }

  // Windows 32-bit BI_RGB screenshots often zero out the alpha byte across the whole bitmap.
  // Promote all-zero alpha to 0xFF so screenshots aren't invisible transparent images.
  if (bpp === 32 && !anyNonZeroAlpha) {
    for (let y = 0; y < height; y++) {
      const dstRow = y * (1 + width * 4);
      for (let x = 0; x < width; x++) {
        rawPngRows[dstRow + 1 + x * 4 + 3] = 255;
      }
    }
  }

  return encodeRgbaPng(width, height, rawPngRows);
}

export function bmpToPng(bmp: Uint8Array): Uint8Array | null {
  if (bmp.length < 54 || bmp[0] !== 0x42 || bmp[1] !== 0x4d) return null;
  const dv = new DataView(bmp.buffer, bmp.byteOffset, bmp.byteLength);
  const bfOffBits = dv.getUint32(10, true);
  const pixelOffsetHint = bfOffBits >= 14 ? bfOffBits - 14 : undefined;
  return dibToPng(bmp.subarray(14), pixelOffsetHint);
}

function encodeRgbaPng(width: number, height: number, filteredScanlines: Uint8Array): Uint8Array {
  const sig = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = new Uint8Array(13);
  const ihdrView = new DataView(ihdr.buffer);
  ihdrView.setUint32(0, width, false);
  ihdrView.setUint32(4, height, false);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type RGBA
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace

  const compressed = deflateSync(filteredScanlines, { level: 3 });

  const ihdrChunk = buildPngChunk("IHDR", ihdr);
  const idatChunk = buildPngChunk("IDAT", new Uint8Array(compressed));
  const iendChunk = buildPngChunk("IEND", new Uint8Array(0));

  const out = new Uint8Array(sig.length + ihdrChunk.length + idatChunk.length + iendChunk.length);
  let pos = 0;
  out.set(sig, pos);
  pos += sig.length;
  out.set(ihdrChunk, pos);
  pos += ihdrChunk.length;
  out.set(idatChunk, pos);
  pos += idatChunk.length;
  out.set(iendChunk, pos);
  return out;
}

function buildPngChunk(type: string, data: Uint8Array): Uint8Array {
  const chunk = new Uint8Array(12 + data.length);
  const dv = new DataView(chunk.buffer);
  dv.setUint32(0, data.length, false);
  chunk[4] = type.charCodeAt(0);
  chunk[5] = type.charCodeAt(1);
  chunk[6] = type.charCodeAt(2);
  chunk[7] = type.charCodeAt(3);
  chunk.set(data, 8);
  const crc = crc32(chunk.subarray(4, 8 + data.length));
  dv.setUint32(8 + data.length, crc, false);
  return chunk;
}

const CRC32_TABLE = (() => {
  const tbl = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    tbl[n] = c >>> 0;
  }
  return tbl;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    c = CRC32_TABLE[(c ^ bytes[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function countTrailingZeros(mask: number): number {
  if (mask === 0) return 0;
  let m = mask >>> 0;
  let n = 0;
  while ((m & 1) === 0) {
    m >>>= 1;
    n++;
  }
  return n;
}

function scaleMaskedChannel(pixel: number, mask: number, shift: number, maxVal: number): number {
  if (mask === 0 || maxVal === 0) return 0;
  const raw = (pixel & mask) >>> shift;
  if (maxVal === 255) return raw;
  return Math.round((raw * 255) / maxVal);
}

// ---- Drag-drop / pasted file path extraction & image loading ----

/**
 * Parses pasted or dragged text (single path, quoted path, `file://` URI, or
 * multi-line dropped paths). Only succeeds if EVERY non-empty token resolves to
 * an existing regular image file on disk — normal text is never hijacked.
 */
export function extractImageFilePaths(rawText: string): string[] {
  const trimmed = rawText.trim();
  if (!trimmed) return [];

  const tokens = splitPathTokens(trimmed);
  if (tokens.length === 0) return [];

  const resolved: string[] = [];
  for (const tok of tokens) {
    const normalized = normalizeFileToken(tok);
    if (!normalized || !IMAGE_EXT_RE.test(normalized)) {
      return [];
    }
    try {
      if (!existsSync(normalized) || !statSync(normalized).isFile()) {
        return [];
      }
      resolved.push(normalized);
    } catch {
      return [];
    }
  }
  return resolved;
}

function splitPathTokens(raw: string): string[] {
  const lines = raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length > 1) {
    return lines;
  }

  // Single line may contain multiple space-separated quoted paths from drag-and-drop
  const tokens: string[] = [];
  let i = 0;
  while (i < raw.length) {
    while (i < raw.length && /\s/.test(raw[i]!)) i++;
    if (i >= raw.length) break;

    const ch = raw[i]!;
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i++;
      let tok = "";
      while (i < raw.length && raw[i] !== quote) {
        tok += raw[i]!;
        i++;
      }
      if (i < raw.length && raw[i] === quote) i++;
      if (tok) tokens.push(tok);
    } else {
      // Unquoted token, respecting backslash-escaped spaces (e.g. macOS/Unix drag-drop)
      let tok = "";
      while (i < raw.length) {
        const cur = raw[i]!;
        if (cur === "\\" && i + 1 < raw.length && raw[i + 1] === " ") {
          tok += " ";
          i += 2;
          continue;
        }
        if (/\s/.test(cur)) break;
        tok += cur;
        i++;
      }
      if (tok) tokens.push(tok);
    }
  }

  // If unquoted spaces split a single unquoted Windows path (e.g. `C:\My Images\shot.png`),
  // also check the whole trimmed line as a single path.
  if (tokens.length > 1 && !raw.includes('"') && !raw.includes("'") && existsSync(raw.trim())) {
    return [raw.trim()];
  }
  return tokens;
}

function normalizeFileToken(tok: string): string | null {
  let s = tok.trim();
  if (
    (s.startsWith('"') && s.endsWith('"')) ||
    (s.startsWith("'") && s.endsWith("'"))
  ) {
    s = s.slice(1, -1).trim();
  }
  if (!s) return null;

  if (/^file:\/\//i.test(s)) {
    try {
      const u = new URL(s);
      if (u.protocol !== "file:") return null;
      let p = decodeURIComponent(u.pathname);
      if (/^\/[A-Za-z]:/.test(p)) {
        p = p.slice(1);
      }
      if (process.platform === "win32") {
        p = p.replace(/\//g, "\\");
      } else if (p.startsWith("//")) {
        // `file:////tmp/x` (4 slashes) yields pathname `//tmp/x`; normalize for POSIX.
        p = p.replace(/^\/+/, "/");
      }
      return p;
    } catch {
      return null;
    }
  }

  return s;
}

export function loadImageFromFile(
  filePath: string,
  maxBytes = MAX_IMAGE_BYTES,
): {
  bytes: Uint8Array;
  mimeType: SupportedImageMime;
  width?: number;
  height?: number;
  name: string;
  path: string;
} {
  const st = statSync(filePath);
  if (!st.isFile()) {
    throw new Error(`Not a file: ${filePath}`);
  }
  if (st.size === 0) {
    throw new Error(`Empty image file: ${filePath}`);
  }
  if (st.size > maxBytes) {
    throw new Error(
      `Image exceeds ${formatByteSize(maxBytes)} limit (${formatByteSize(st.size)})`,
    );
  }

  const raw = new Uint8Array(readFileSync(filePath));
  const sniffed = sniffImageMime(raw);
  const ext = extname(filePath).toLowerCase();

  let bytes: Uint8Array = raw;
  let mimeType: SupportedImageMime | null = null;

  if (sniffed === "image/bmp" || (!sniffed && ext === ".bmp")) {
    const converted = bmpToPng(raw);
    if (!converted) {
      throw new Error(`Unsupported BMP encoding: ${basename(filePath)}`);
    }
    bytes = converted;
    mimeType = "image/png";
  } else if (sniffed) {
    mimeType = sniffed;
  } else if (ext === ".png") {
    mimeType = "image/png";
  } else if (ext === ".jpg" || ext === ".jpeg") {
    mimeType = "image/jpeg";
  } else if (ext === ".gif") {
    mimeType = "image/gif";
  } else if (ext === ".webp") {
    mimeType = "image/webp";
  }

  if (!mimeType) {
    throw new Error(`Unsupported image format: ${basename(filePath)}`);
  }

  const dims = getImageDimensions(bytes, mimeType);
  return {
    bytes,
    mimeType,
    ...(dims ? { width: dims.width, height: dims.height } : {}),
    name: basename(filePath),
    path: filePath,
  };
}

export function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1).replace(/\.0$/, "")} MB`;
}

export function formatImageMeta(img: {
  mimeType: string;
  size: number;
  width?: number;
  height?: number;
}): string {
  const shortType = img.mimeType.split("/")[1]?.toUpperCase().replace("JPEG", "JPG") ?? "IMG";
  const parts: string[] = [shortType];
  if (img.width && img.height) {
    parts.push(`${img.width}×${img.height}`);
  }
  parts.push(formatByteSize(img.size));
  return parts.join(" · ");
}

export function cacheClipboardImageToTemp(
  bytes: Uint8Array,
  mimeType: SupportedImageMime,
  blobId: string,
): string | undefined {
  const ext =
    mimeType === "image/jpeg"
      ? "jpg"
      : mimeType === "image/gif"
        ? "gif"
        : mimeType === "image/webp"
          ? "webp"
          : "png";
  const dir = join(tmpdir(), "agy-omp-clipboard");
  const filePath = join(dir, `${blobId.slice(0, 12)}.${ext}`);
  try {
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true });
    }
    if (!existsSync(filePath)) {
      writeFileSync(filePath, bytes);
    }
    return filePath;
  } catch {
    return undefined;
  }
}

// ---- Large paste collapsing ----

export function shouldCollapseLargePaste(text: string): boolean {
  const normalized = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  if (normalized.length > LARGE_PASTE_CHARS) return true;
  return normalized.split("\n").length > LARGE_PASTE_LINES;
}

export function formatPasteToken(n: number, lineCount: number, charCount: number): string {
  return lineCount > 1 ? `[Paste #${n}, +${lineCount} lines]` : `[Paste #${n}, ${charCount} chars]`;
}

export function expandPasteTokens(text: string, pastes: PastedTextChip[]): string {
  if (pastes.length === 0) return text;
  let out = text;
  for (const p of pastes) {
    if (out.includes(p.token)) {
      out = out.split(p.token).join(p.content);
    }
  }
  return out;
}

export function pruneUnusedPastes(text: string, pastes: PastedTextChip[]): PastedTextChip[] {
  if (pastes.length === 0) return pastes;
  const kept = pastes.filter((p) => text.includes(p.token));
  return kept.length === pastes.length ? pastes : kept;
}

// ---- Native Clipboard Readers ----

const CF_BITMAP = 2;
const CF_DIB = 8;
const CF_UNICODETEXT = 13;
const CF_HDROP = 15;
const CF_DIBV5 = 17;

interface WinClipboardFfi {
  user32: {
    symbols: {
      OpenClipboard: (hwnd: number | null) => boolean;
      CloseClipboard: () => boolean;
      GetClipboardData: (format: number) => number | bigint | null;
      IsClipboardFormatAvailable: (format: number) => boolean;
      RegisterClipboardFormatA: (name: Uint8Array) => number;
    };
  };
  kernel32: {
    symbols: {
      GlobalLock: (hMem: number | bigint) => number | bigint | null;
      GlobalUnlock: (hMem: number | bigint) => boolean;
      GlobalSize: (hMem: number | bigint) => number | bigint;
    };
  };
  shell32: {
    symbols: {
      DragQueryFileW: (
        hDrop: number | bigint,
        iFile: number,
        lpszFile: number | null,
        cch: number,
      ) => number;
    };
  };
  pngFormat: number;
  toBuffer: (ptr: number, byteOffset: number, byteLength: number) => Uint8Array;
  ptr: (buf: Uint8Array) => number;
}

let cachedWinFfi: WinClipboardFfi | null | undefined;

function getWinClipboardFfi(): WinClipboardFfi | null {
  if (cachedWinFfi !== undefined) return cachedWinFfi;
  if (process.platform !== "win32") {
    cachedWinFfi = null;
    return null;
  }
  try {
    // Dynamic import / require keeps non-Bun or non-Windows environments safe
    const ffi = require("bun:ffi") as typeof import("bun:ffi");
    const user32 = ffi.dlopen("user32.dll", {
      OpenClipboard: { args: [ffi.FFIType.ptr], returns: ffi.FFIType.bool },
      CloseClipboard: { args: [], returns: ffi.FFIType.bool },
      GetClipboardData: { args: [ffi.FFIType.u32], returns: ffi.FFIType.ptr },
      IsClipboardFormatAvailable: { args: [ffi.FFIType.u32], returns: ffi.FFIType.bool },
      RegisterClipboardFormatA: { args: [ffi.FFIType.cstring], returns: ffi.FFIType.u32 },
    });
    const kernel32 = ffi.dlopen("kernel32.dll", {
      GlobalLock: { args: [ffi.FFIType.ptr], returns: ffi.FFIType.ptr },
      GlobalUnlock: { args: [ffi.FFIType.ptr], returns: ffi.FFIType.bool },
      GlobalSize: { args: [ffi.FFIType.ptr], returns: ffi.FFIType.u64 },
    });
    const shell32 = ffi.dlopen("shell32.dll", {
      DragQueryFileW: {
        args: [ffi.FFIType.ptr, ffi.FFIType.u32, ffi.FFIType.ptr, ffi.FFIType.u32],
        returns: ffi.FFIType.u32,
      },
    });
    const pngFormat = user32.symbols.RegisterClipboardFormatA(
      new TextEncoder().encode("PNG\0"),
    );
    cachedWinFfi = {
      user32: user32 as unknown as WinClipboardFfi["user32"],
      kernel32: kernel32 as unknown as WinClipboardFfi["kernel32"],
      shell32: shell32 as unknown as WinClipboardFfi["shell32"],
      pngFormat,
      toBuffer: ffi.toBuffer as unknown as WinClipboardFfi["toBuffer"],
      ptr: ffi.ptr as unknown as WinClipboardFfi["ptr"],
    };
    return cachedWinFfi;
  } catch {
    cachedWinFfi = null;
    return null;
  }
}

function readGlobalHandleBytes(
  win: WinClipboardFfi,
  handle: number | bigint,
): Uint8Array | null {
  const sz = Number(win.kernel32.symbols.GlobalSize(handle));
  if (!Number.isFinite(sz) || sz <= 0) return null;
  const memPtr = win.kernel32.symbols.GlobalLock(handle);
  if (!memPtr) return null;
  try {
    const view = win.toBuffer(Number(memPtr), 0, sz);
    // Copy immediately before GlobalUnlock / CloseClipboard frees or moves memory
    return new Uint8Array(view);
  } finally {
    win.kernel32.symbols.GlobalUnlock(handle);
  }
}

function readWindowsClipboardSync(): {
  result: ClipboardReadResult;
  needsPsImageFallback: boolean;
  needsPsTextFallback: boolean;
  needsPsDropFallback: boolean;
} {
  const win = getWinClipboardFfi();
  if (!win) {
    return {
      result: { kind: "empty" },
      needsPsImageFallback: false,
      needsPsTextFallback: true,
      needsPsDropFallback: false,
    };
  }

  const hasDrop = win.user32.symbols.IsClipboardFormatAvailable(CF_HDROP);
  const hasPng = win.pngFormat > 0 && win.user32.symbols.IsClipboardFormatAvailable(win.pngFormat);
  const hasDibV5 = win.user32.symbols.IsClipboardFormatAvailable(CF_DIBV5);
  const hasDib = win.user32.symbols.IsClipboardFormatAvailable(CF_DIB);
  const hasBitmap = win.user32.symbols.IsClipboardFormatAvailable(CF_BITMAP);
  const hasText = win.user32.symbols.IsClipboardFormatAvailable(CF_UNICODETEXT);

  if (!win.user32.symbols.OpenClipboard(null)) {
    return {
      result: { kind: "empty" },
      needsPsImageFallback: hasPng || hasDibV5 || hasDib || hasBitmap,
      needsPsTextFallback: hasText,
      needsPsDropFallback: hasDrop,
    };
  }

  try {
    // 1. Explorer copied file list (CF_HDROP)
    let dropUnavailable = false;
    if (hasDrop) {
      const hDrop = win.user32.symbols.GetClipboardData(CF_HDROP);
      if (!hDrop) {
        dropUnavailable = true;
      } else {
        const count = win.shell32.symbols.DragQueryFileW(hDrop, 0xffffffff, null, 0);
        const paths: string[] = [];
        for (let i = 0; i < count && i < 32; i++) {
          const charsNeeded = win.shell32.symbols.DragQueryFileW(hDrop, i, null, 0);
          if (charsNeeded <= 0 || charsNeeded > 4096) continue;
          const u16 = new Uint16Array(charsNeeded + 1);
          const buf = new Uint8Array(u16.buffer);
          const written = win.shell32.symbols.DragQueryFileW(hDrop, i, win.ptr(buf), charsNeeded + 1);
          if (written > 0) {
            const path = Buffer.from(buf.subarray(0, written * 2)).toString("utf16le");
            if (IMAGE_EXT_RE.test(path) && existsSync(path)) {
              paths.push(path);
            }
          }
        }
        if (paths.length > 0) {
          return {
            result: { kind: "files", paths },
            needsPsImageFallback: false,
            needsPsTextFallback: false,
            needsPsDropFallback: false,
          };
        }
      }
    }

    // 2. Registered "PNG" clipboard format (Chromium, Figma, Snipping Tool, Electron)
    if (hasPng) {
      const hPng = win.user32.symbols.GetClipboardData(win.pngFormat);
      if (hPng) {
        const bytes = readGlobalHandleBytes(win, hPng);
        if (bytes && sniffImageMime(bytes) === "image/png") {
          const dims = getImageDimensions(bytes, "image/png");
          return {
            result: {
              kind: "image",
              bytes,
              mimeType: "image/png",
              ...(dims ? { width: dims.width, height: dims.height } : {}),
            },
            needsPsImageFallback: false,
            needsPsTextFallback: false,
            needsPsDropFallback: false,
          };
        }
      }
    }

    // 3. CF_DIBV5 / CF_DIB -> encode to PNG in pure TypeScript
    for (const fmt of [hasDibV5 ? CF_DIBV5 : 0, hasDib ? CF_DIB : 0]) {
      if (!fmt) continue;
      const hDib = win.user32.symbols.GetClipboardData(fmt);
      if (!hDib) continue;
      const dibBytes = readGlobalHandleBytes(win, hDib);
      if (!dibBytes) continue;
      const pngBytes = dibToPng(dibBytes);
      if (pngBytes) {
        const dims = getImageDimensions(pngBytes, "image/png");
        return {
          result: {
            kind: "image",
            bytes: pngBytes,
            mimeType: "image/png",
            ...(dims ? { width: dims.width, height: dims.height } : {}),
          },
          needsPsImageFallback: false,
          needsPsTextFallback: false,
          needsPsDropFallback: false,
        };
      }
    }

    // Do not let CF_UNICODETEXT (e.g. a copied image URL or fallback text) shadow an unhandled image/drop format
    if (dropUnavailable) {
      return {
        result: { kind: "empty" },
        needsPsImageFallback: hasPng || hasDibV5 || hasDib || hasBitmap,
        needsPsTextFallback: hasText,
        needsPsDropFallback: true,
      };
    }

    if (hasPng || hasDibV5 || hasDib || hasBitmap) {
      return {
        result: { kind: "empty" },
        needsPsImageFallback: true,
        needsPsTextFallback: hasText,
        needsPsDropFallback: false,
      };
    }

    // 4. Plain Unicode text (CF_UNICODETEXT)
    if (hasText) {
      const hText = win.user32.symbols.GetClipboardData(CF_UNICODETEXT);
      if (hText) {
        const bytes = readGlobalHandleBytes(win, hText);
        if (bytes && bytes.length >= 2) {
          const u16 = new Uint16Array(bytes.buffer, bytes.byteOffset, Math.floor(bytes.byteLength / 2));
          let len = u16.indexOf(0);
          if (len === -1) len = u16.length;
          const text = Buffer.from(bytes.subarray(0, len * 2)).toString("utf16le");
          return {
            result: text.length > 0 ? { kind: "text", text } : { kind: "empty" },
            needsPsImageFallback: false,
            needsPsTextFallback: false,
            needsPsDropFallback: false,
          };
        }
      }
    }

    return {
      result: { kind: "empty" },
      needsPsImageFallback: hasPng || hasDibV5 || hasDib || hasBitmap,
      needsPsTextFallback: hasText,
      needsPsDropFallback: hasDrop,
    };
  } finally {
    win.user32.symbols.CloseClipboard();
  }
}

async function runPowerShellClipboard(script: string): Promise<string | null> {
  try {
    const proc = Bun.spawn(
      ["powershell.exe", "-NoProfile", "-NonInteractive", "-Sta", "-Command", script],
      {
        stdin: "ignore",
        stdout: "pipe",
        stderr: "ignore",
      },
    );
    const timer = setTimeout(() => {
      try {
        proc.kill();
      } catch {
        // ignore
      }
    }, 3500);
    const out = await Bun.readableStreamToText(proc.stdout as ReadableStream<Uint8Array>);
    const code = await proc.exited;
    clearTimeout(timer);
    if (code !== 0) return null;
    return out;
  } catch {
    return null;
  }
}

async function readWindowsPsImageFallback(): Promise<ClipboardReadResult | null> {
  const b64 = await runPowerShellClipboard(
    "Add-Type -AssemblyName System.Windows.Forms,System.Drawing; " +
      "$img = [System.Windows.Forms.Clipboard]::GetImage(); " +
      "if ($null -ne $img) { " +
      "  $ms = New-Object System.IO.MemoryStream; " +
      "  $img.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png); " +
      "  [Convert]::ToBase64String($ms.ToArray()) " +
      "}",
  );
  const clean = b64?.trim();
  if (!clean) return null;
  const bytes = new Uint8Array(Buffer.from(clean, "base64"));
  if (sniffImageMime(bytes) !== "image/png") return null;
  const dims = getImageDimensions(bytes, "image/png");
  return {
    kind: "image",
    bytes,
    mimeType: "image/png",
    ...(dims ? { width: dims.width, height: dims.height } : {}),
  };
}

async function readWindowsPsDropFallback(): Promise<ClipboardReadResult | null> {
  const out = await runPowerShellClipboard(
    "Add-Type -AssemblyName System.Windows.Forms; " +
      "$list = [System.Windows.Forms.Clipboard]::GetFileDropList(); " +
      "foreach ($f in $list) { Write-Output $f }",
  );
  if (!out) return null;
  const paths = out
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((p) => p && IMAGE_EXT_RE.test(p) && existsSync(p));
  return paths.length > 0 ? { kind: "files", paths } : null;
}

async function readWindowsPsTextFallback(): Promise<string | null> {
  const out = await runPowerShellClipboard(
    "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; " +
      "Get-Clipboard -Raw",
  );
  if (!out) return null;
  const trimmed = out.replace(/\r\n$/, "");
  return trimmed.length > 0 ? trimmed : null;
}

export async function readClipboard(): Promise<ClipboardReadResult> {
  if (process.platform === "win32") {
    const sync = readWindowsClipboardSync();
    if (sync.result.kind !== "empty") return sync.result;

    if (sync.needsPsDropFallback) {
      const dropped = await readWindowsPsDropFallback();
      if (dropped) return dropped;
    }
    if (sync.needsPsImageFallback) {
      const img = await readWindowsPsImageFallback();
      if (img) return img;
    }
    if (sync.needsPsTextFallback) {
      const txt = await readWindowsPsTextFallback();
      if (txt) return { kind: "text", text: txt };
    }
    return { kind: "empty" };
  }

  // POSIX fallback (macOS pbpaste / Linux wl-paste or xclip)
  const text = await readClipboardText();
  return text ? { kind: "text", text } : { kind: "empty" };
}

export async function readClipboardText(): Promise<string | null> {
  if (process.platform === "win32") {
    const sync = readWindowsClipboardSync();
    if (sync.result.kind === "text") return sync.result.text;
    if (sync.needsPsTextFallback) {
      return readWindowsPsTextFallback();
    }
    return null;
  }

  const cmd =
    process.platform === "darwin"
      ? ["pbpaste"]
      : process.env.WAYLAND_DISPLAY
        ? ["wl-paste", "--no-newline"]
        : ["xclip", "-selection", "clipboard", "-o"];
  try {
    const proc = Bun.spawn(cmd, { stdin: "ignore", stdout: "pipe", stderr: "ignore" });
    const out = await Bun.readableStreamToText(proc.stdout as ReadableStream<Uint8Array>);
    const code = await proc.exited;
    if (code !== 0 || out.length === 0) return null;
    return out;
  } catch {
    return null;
  }
}
