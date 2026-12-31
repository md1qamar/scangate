import { createHash } from 'node:crypto';

export function makeFingerprint(parts: Array<string | number | undefined>): string {
  const normalized = parts
    .map((p) => (p === undefined ? '' : String(p).trim().toLowerCase()))
    .join('|');
  return createHash('sha256').update(normalized).digest('hex').slice(0, 16);
}

export function normalizeIdentifier(raw: string): string {
  const trimmed = raw.trim();
  const segments = trimmed.split('.').map((s) => s.trim().replace(/^["`[]|["`\]]$/g, ''));
  if (segments.length >= 2 && segments[0]?.toLowerCase() === 'public') {
    segments.shift();
  }
  return (segments[segments.length - 1] || trimmed).toLowerCase();
}

export function normalizeTablePath(raw: string): string {
  const cleaned = raw.trim().replace(/;+$/, '');
  const parts = cleaned
    .split('.')
    .map((s) => s.trim().replace(/^["`[]|["`\]]$/g, '').toLowerCase())
    .filter(Boolean);
  if (parts.length >= 2 && parts[0] === 'public') {
    return parts.slice(1).join('.');
  }
  return parts[parts.length - 1] || cleaned.toLowerCase();
}

export function offsetToLineCol(content: string, offset: number): { line: number; column: number } {
  const clamped = Math.max(0, Math.min(offset, content.length));
  let line = 1;
  let lastNewline = -1;
  for (let i = 0; i < clamped; i++) {
    if (content.charCodeAt(i) === 10) {
      line += 1;
      lastNewline = i;
    }
  }
  return {
    line,
    column: clamped - lastNewline,
  };
}

export function toPosixRelative(rootDir: string, filePath: string): string {
  const normRoot = rootDir.replace(/\\/g, '/').replace(/\/+$/, '');
  const normFile = filePath.replace(/\\/g, '/');
  if (normFile.toLowerCase().startsWith(normRoot.toLowerCase() + '/')) {
    return normFile.slice(normRoot.length + 1);
  }
  return normFile;
}
