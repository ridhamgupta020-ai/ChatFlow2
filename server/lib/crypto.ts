import crypto from 'node:crypto';
import net from 'node:net';

const SCRYPT_KEYLEN = 64;

export function hashSecret(plain: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(plain, salt, SCRYPT_KEYLEN).toString('hex');
  return `${salt}:${derived}`;
}

export function verifySecret(plain: string, stored: string | null | undefined): boolean {
  if (!stored || !stored.includes(':')) {
    return false;
  }
  const [salt, keyHex] = stored.split(':');
  if (!salt || !keyHex) {
    return false;
  }
  try {
    const keyBuf = Buffer.from(keyHex, 'hex');
    const derivedBuf = crypto.scryptSync(plain, salt, SCRYPT_KEYLEN);
    if (keyBuf.length !== derivedBuf.length) {
      return false;
    }
    return crypto.timingSafeEqual(keyBuf, derivedBuf);
  } catch {
    return false;
  }
}

export function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

export function generateOpaqueToken(bytes = 32): string {
  return crypto.randomBytes(bytes).toString('base64url');
}

export function generateNumericOtp(digits = 6): string {
  const max = 10 ** digits;
  const num = crypto.randomInt(0, max);
  return String(num).padStart(digits, '0');
}

export function isValidUuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}

const ALLOWED_MIME_PREFIXES = ['image/', 'video/', 'audio/'];
const ALLOWED_DOCUMENT_MIMES = new Set([
  'application/pdf',
  'text/plain',
  'text/csv',
  'application/json',
  'application/zip',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.ms-excel',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
]);

export function isAllowedMimeType(mime: string): boolean {
  const clean = mime.toLowerCase().split(';')[0].trim();
  if (clean === 'image/svg+xml') {
    // Disallow raw SVG uploads as attachments to prevent stored XSS
    return false;
  }
  if (ALLOWED_MIME_PREFIXES.some((p) => clean.startsWith(p))) {
    return true;
  }
  return ALLOWED_DOCUMENT_MIMES.has(clean);
}

export function validateFileMagicBytes(buffer: Buffer, declaredMime: string): boolean {
  if (buffer.length === 0) {
    return false;
  }
  const mime = declaredMime.toLowerCase().split(';')[0].trim();
  if (mime === 'image/jpeg' || mime === 'image/jpg') {
    return buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  }
  if (mime === 'image/png') {
    return (
      buffer.length >= 8 &&
      buffer[0] === 0x89 &&
      buffer[1] === 0x50 &&
      buffer[2] === 0x4e &&
      buffer[3] === 0x47
    );
  }
  if (mime === 'image/gif') {
    const header = buffer.subarray(0, 6).toString('ascii');
    return header === 'GIF87a' || header === 'GIF89a';
  }
  if (mime === 'image/webp') {
    return (
      buffer.length >= 12 &&
      buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
      buffer.subarray(8, 12).toString('ascii') === 'WEBP'
    );
  }
  if (mime === 'application/pdf') {
    return buffer.subarray(0, 5).toString('ascii') === '%PDF-';
  }
  if (mime === 'application/zip' || mime.includes('openxmlformats')) {
    return buffer.length >= 4 && buffer[0] === 0x50 && buffer[1] === 0x4b;
  }
  if (mime.startsWith('audio/webm') || mime.startsWith('video/webm')) {
    return (
      buffer.length >= 4 &&
      buffer[0] === 0x1a &&
      buffer[1] === 0x45 &&
      buffer[2] === 0xdf &&
      buffer[3] === 0xa3
    );
  }
  if (mime.startsWith('audio/ogg') || mime.startsWith('video/ogg')) {
    return buffer.subarray(0, 4).toString('ascii') === 'OggS';
  }
  if (mime === 'audio/mpeg' || mime === 'audio/mp3') {
    return (
      (buffer[0] === 0x49 && buffer[1] === 0x44 && buffer[2] === 0x33) ||
      (buffer[0] === 0xff && (buffer[1] & 0xe0) === 0xe0)
    );
  }
  if (mime === 'audio/wav' || mime === 'audio/wave') {
    return (
      buffer.length >= 12 &&
      buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
      buffer.subarray(8, 12).toString('ascii') === 'WAVE'
    );
  }
  if (mime.startsWith('video/mp4') || mime.startsWith('audio/mp4') || mime === 'audio/m4a') {
    return buffer.length >= 8 && buffer.subarray(4, 8).toString('ascii') === 'ftyp';
  }
  // For text/plain, text/csv, application/json: reject NUL bytes
  if (mime === 'text/plain' || mime === 'text/csv' || mime === 'application/json') {
    return !buffer.includes(0x00);
  }
  return isAllowedMimeType(mime);
}

export function isSafePublicHttpUrl(rawUrl: string): URL | null {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return null;
  }
  const hostname = parsed.hostname.toLowerCase();
  if (
    hostname === 'localhost' ||
    hostname === '127.0.0.1' ||
    hostname === '::1' ||
    hostname === '0.0.0.0' ||
    hostname.endsWith('.local') ||
    hostname.endsWith('.internal') ||
    hostname === 'metadata.google.internal'
  ) {
    return null;
  }
  if (net.isIP(hostname)) {
    // Reject private IPv4/IPv6 ranges
    if (
      hostname.startsWith('10.') ||
      hostname.startsWith('127.') ||
      hostname.startsWith('169.254.') ||
      hostname.startsWith('192.168.') ||
      /^172\.(1[6-9]|2\d|3[01])\./.test(hostname) ||
      hostname.startsWith('fc') ||
      hostname.startsWith('fd') ||
      hostname.startsWith('fe80')
    ) {
      return null;
    }
  }
  return parsed;
}

export function isSafeRedirectDestination(rawTarget: string, allowedOrigins: string[]): boolean {
  const trimmed = rawTarget.trim();
  if (!trimmed || trimmed.length > 512) return false;
  if (trimmed.includes('\\')) return false;

  // Allow safe relative paths (e.g. '/auth/supabase-callback', '/')
  if (trimmed.startsWith('/')) {
    return !trimmed.startsWith('//');
  }

  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return false;
    }
    return allowedOrigins.includes(parsed.origin);
  } catch {
    return false;
  }
}
