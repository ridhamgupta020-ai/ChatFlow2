import type React from 'react';

import wallpaperMidnightDune from '../assets/images/wallpaper_midnight_dune_1797277383706.jpg';
import wallpaperObsidian from '../assets/images/wallpaper_obsidian_minimal_1797269450050.jpg';
import wallpaperSagePlaster from '../assets/images/wallpaper_sage_plaster_1797277383223.jpg';
import wallpaperWarmLinen from '../assets/images/wallpaper_warm_linen_1797269449068.jpg';

export type WallpaperPatternId = 'none' | 'doodle' | 'grid' | 'topo' | 'dots';
export type WallpaperCategory = 'texture' | 'solid' | 'pattern';

export interface WallpaperPreset {
  id: string;
  label: string;
  category: WallpaperCategory;
  tone: 'light' | 'dark' | 'adaptive';
  color?: string;
  imageSrc?: string;
  pattern?: WallpaperPatternId;
  description: string;
}

export interface WallpaperConfig {
  base: string;
  dim: number;
  pattern: WallpaperPatternId;
}

export const WALLPAPER_PRESETS: WallpaperPreset[] = [
  {
    id: 'default',
    label: 'Clean Minimal',
    category: 'solid',
    tone: 'adaptive',
    description: 'Matches your active Light or Dark theme',
  },
  {
    id: 'obsidian',
    label: 'Obsidian Slate',
    category: 'texture',
    tone: 'dark',
    imageSrc: wallpaperObsidian,
    description: 'Matte dark architectural stone grain',
  },
  {
    id: 'midnight_dune',
    label: 'Midnight Dune',
    category: 'texture',
    tone: 'dark',
    imageSrc: wallpaperMidnightDune,
    description: 'Deep slate sand ripples with soft shadow',
  },
  {
    id: 'linen',
    label: 'Warm Linen',
    category: 'texture',
    tone: 'light',
    imageSrc: wallpaperWarmLinen,
    description: 'Soft woven paper finish',
  },
  {
    id: 'sage_plaster',
    label: 'Sage Plaster',
    category: 'texture',
    tone: 'light',
    imageSrc: wallpaperSagePlaster,
    description: 'Muted mineral sage limewash texture',
  },
  {
    id: 'solid_dark',
    label: 'Pure Charcoal',
    category: 'solid',
    tone: 'dark',
    color: '#121212',
    description: 'Low-glare neutral dark canvas',
  },
  {
    id: 'slate_navy',
    label: 'Slate Navy',
    category: 'solid',
    tone: 'dark',
    color: '#131A26',
    description: 'Deep cool midnight surface',
  },
  {
    id: 'espresso',
    label: 'Warm Espresso',
    category: 'solid',
    tone: 'dark',
    color: '#1C1512',
    description: 'Rich warm umber backdrop',
  },
  {
    id: 'deep_forest',
    label: 'Deep Forest',
    category: 'solid',
    tone: 'dark',
    color: '#111C18',
    description: 'Calm botanical dark pine',
  },
  {
    id: 'soft_sand',
    label: 'Soft Sand',
    category: 'solid',
    tone: 'light',
    color: '#F4EFE6',
    description: 'Warm daylight paper tone',
  },
  {
    id: 'mist_gray',
    label: 'Mist Gray',
    category: 'solid',
    tone: 'light',
    color: '#EEF1F4',
    description: 'Crisp cool studio neutral',
  },
  {
    id: 'pattern_doodle',
    label: 'Chat Doodles',
    category: 'pattern',
    tone: 'adaptive',
    pattern: 'doodle',
    description: 'Subtle messaging linework motif',
  },
  {
    id: 'pattern_grid',
    label: 'Drafting Grid',
    category: 'pattern',
    tone: 'adaptive',
    pattern: 'grid',
    description: 'Precision hairline architectural grid',
  },
  {
    id: 'pattern_topo',
    label: 'Topographic',
    category: 'pattern',
    tone: 'adaptive',
    pattern: 'topo',
    description: 'Organic contour elevation lines',
  },
  {
    id: 'pattern_dots',
    label: 'Micro Dots',
    category: 'pattern',
    tone: 'adaptive',
    pattern: 'dots',
    description: 'Minimalist calibrated dot matrix',
  },
];

export const WALLPAPER_PATTERN_OPTIONS: Array<{ id: WallpaperPatternId; label: string }> = [
  { id: 'none', label: 'None' },
  { id: 'doodle', label: 'Doodles' },
  { id: 'grid', label: 'Grid' },
  { id: 'topo', label: 'Contours' },
  { id: 'dots', label: 'Dots' },
];

export const QUICK_CUSTOM_HEX_SWATCHES = [
  '#0F172A',
  '#1E1B2E',
  '#1F1612',
  '#13221D',
  '#27272A',
  '#FAF7F2',
  '#EDF2F7',
  '#F2ECE4',
];

const PRESET_MAP = new Map(WALLPAPER_PRESETS.map((p) => [p.id, p]));
const VALID_PATTERNS = new Set<WallpaperPatternId>(['none', 'doodle', 'grid', 'topo', 'dots']);

export function isValidWallpaperUploadUrl(val: string): boolean {
  return /^\/api\/v1\/wallpapers\/[a-zA-Z0-9_-]+\.(jpg|jpeg|png|webp)$/.test(val);
}

export function isValidCustomSolid(val: string): boolean {
  return /^solid:#[0-9a-fA-F]{6}$/.test(val);
}

export function parseChatWallpaper(raw: string | undefined | null): WallpaperConfig {
  const fallback: WallpaperConfig = { base: 'default', dim: 0, pattern: 'none' };
  if (!raw || typeof raw !== 'string') return fallback;

  const parts = raw
    .trim()
    .split(';')
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length === 0) return fallback;

  const baseCandidate = parts[0];
  let base = 'default';
  if (PRESET_MAP.has(baseCandidate)) {
    base = baseCandidate;
  } else if (isValidCustomSolid(baseCandidate)) {
    base = `solid:${baseCandidate.slice(6).toUpperCase()}`;
  } else if (isValidWallpaperUploadUrl(baseCandidate)) {
    base = baseCandidate;
  }

  let dim = 0;
  let pattern: WallpaperPatternId = PRESET_MAP.get(base)?.pattern ?? 'none';
  let explicitPattern = false;

  for (const mod of parts.slice(1)) {
    if (mod.startsWith('dim=')) {
      const parsedDim = Number(mod.slice(4));
      if (Number.isFinite(parsedDim)) {
        dim = Math.min(75, Math.max(0, Math.round(parsedDim)));
      }
    } else if (mod.startsWith('pat=')) {
      const patCandidate = mod.slice(4) as WallpaperPatternId;
      if (VALID_PATTERNS.has(patCandidate)) {
        pattern = patCandidate;
        explicitPattern = true;
      }
    }
  }

  const presetPattern = PRESET_MAP.get(base)?.pattern;
  if (presetPattern && !explicitPattern) {
    pattern = presetPattern;
  }

  return { base, dim, pattern };
}

export function serializeChatWallpaper(config: WallpaperConfig): string {
  const base =
    PRESET_MAP.has(config.base) || isValidCustomSolid(config.base) || isValidWallpaperUploadUrl(config.base)
      ? config.base
      : 'default';

  const modifiers: string[] = [];
  const cleanDim = Math.min(75, Math.max(0, Math.round(config.dim)));
  if (cleanDim > 0) {
    modifiers.push(`dim=${cleanDim}`);
  }

  const presetDefaultPat = PRESET_MAP.get(base)?.pattern ?? 'none';
  if (config.pattern !== 'none' && config.pattern !== presetDefaultPat) {
    modifiers.push(`pat=${config.pattern}`);
  }

  return modifiers.length > 0 ? `${base};${modifiers.join(';')}` : base;
}

export function isHexColorDark(hex: string): boolean {
  const clean = hex.replace('#', '');
  if (!/^[0-9a-fA-F]{6}$/.test(clean)) return true;
  const r = parseInt(clean.slice(0, 2), 16);
  const g = parseInt(clean.slice(2, 4), 16);
  const b = parseInt(clean.slice(4, 6), 16);
  const luminance = 0.299 * r + 0.587 * g + 0.114 * b;
  return luminance < 145;
}

export function getPatternCssStyle(pattern: WallpaperPatternId, isDarkSurface: boolean): React.CSSProperties | null {
  if (pattern === 'none') return null;

  const strokeColor = isDarkSurface ? '#FFFFFF' : '#171717';
  const strokeOpacity = isDarkSurface ? 0.08 : 0.075;
  let svg = '';
  let size = '48px 48px';

  if (pattern === 'grid') {
    size = '28px 28px';
    svg = `<svg xmlns="http://www.w3.org/2000/svg" width="28" height="28" viewBox="0 0 28 28"><path d="M28 0H0v28" fill="none" stroke="${strokeColor}" stroke-opacity="${strokeOpacity}" stroke-width="1"/></svg>`;
  } else if (pattern === 'dots') {
    size = '20px 20px';
    svg = `<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 20 20"><circle cx="4" cy="4" r="1.15" fill="${strokeColor}" fill-opacity="${strokeOpacity + 0.02}"/></svg>`;
  } else if (pattern === 'topo') {
    size = '96px 96px';
    svg = `<svg xmlns="http://www.w3.org/2000/svg" width="96" height="96" viewBox="0 0 96 96"><path d="M0 24c16-10 32 10 48 0s32-10 48 0M0 56c18-12 30 12 48 0s30-12 48 0M0 84c14-8 34 8 48 0s34-8 48 0" fill="none" stroke="${strokeColor}" stroke-opacity="${strokeOpacity}" stroke-width="1.1"/></svg>`;
  } else if (pattern === 'doodle') {
    size = '84px 84px';
    svg = `<svg xmlns="http://www.w3.org/2000/svg" width="84" height="84" viewBox="0 0 84 84"><g fill="none" stroke="${strokeColor}" stroke-opacity="${strokeOpacity + 0.015}" stroke-width="1.15" stroke-linecap="round" stroke-linejoin="round"><rect x="10" y="12" width="20" height="14" rx="5"/><path d="M16 26l-3 4v-4"/><path d="M58 14l10 5-10 5 2.5-5z"/><circle cx="24" cy="60" r="7"/><path d="M21 60c1.5 2 4.5 2 6 0"/><path d="M56 54h14M63 47v14"/><path d="M42 36l3 3-3 3-3-3z"/></g></svg>`;
  }

  if (!svg) return null;
  return {
    backgroundImage: `url("data:image/svg+xml,${encodeURIComponent(svg)}")`,
    backgroundRepeat: 'repeat',
    backgroundSize: size,
  };
}

export interface ResolvedWallpaperLayers {
  config: WallpaperConfig;
  label: string;
  baseStyle: React.CSSProperties;
  patternStyle: React.CSSProperties | null;
  dimOpacity: number;
  isDarkSurface: boolean;
  isCustomUpload: boolean;
  isCustomColor: boolean;
}

export function resolveWallpaperLayers(
  rawWallpaper: string | undefined | null,
  resolvedTheme: 'light' | 'dark',
): ResolvedWallpaperLayers {
  const config = parseChatWallpaper(rawWallpaper);
  const preset = PRESET_MAP.get(config.base);
  const isCustomUpload = isValidWallpaperUploadUrl(config.base);
  const isCustomColor = isValidCustomSolid(config.base);

  let baseStyle: React.CSSProperties = {};
  let isDarkSurface = resolvedTheme === 'dark';
  let label = preset?.label ?? 'Custom Wallpaper';

  if (isCustomUpload) {
    baseStyle = {
      backgroundColor: resolvedTheme === 'dark' ? '#0B0B0B' : '#181818',
      backgroundImage: `url(${config.base})`,
      backgroundSize: 'cover',
      backgroundPosition: 'center',
    };
    isDarkSurface = true;
    label = 'Custom Photo';
  } else if (isCustomColor) {
    const hex = config.base.slice(6);
    baseStyle = { backgroundColor: hex };
    isDarkSurface = isHexColorDark(hex);
    label = `Custom ${hex}`;
  } else if (preset?.imageSrc) {
    baseStyle = {
      backgroundColor: preset.tone === 'dark' ? '#101010' : '#F4F3EF',
      backgroundImage: `url(${preset.imageSrc})`,
      backgroundSize: 'cover',
      backgroundPosition: 'center',
    };
    isDarkSurface = preset.tone === 'dark';
  } else if (preset?.color) {
    baseStyle = { backgroundColor: preset.color };
    isDarkSurface = preset.tone === 'dark';
  } else {
    // Adaptive default or adaptive pattern
    baseStyle = {
      backgroundColor: resolvedTheme === 'dark' ? '#0B0B0B' : '#FAFAFA',
    };
    isDarkSurface = resolvedTheme === 'dark';
  }

  const effectiveDarkSurface = config.dim >= 35 ? true : isDarkSurface;
  const patternStyle = getPatternCssStyle(config.pattern, effectiveDarkSurface);

  return {
    config,
    label,
    baseStyle,
    patternStyle,
    dimOpacity: config.dim / 100,
    isDarkSurface: effectiveDarkSurface,
    isCustomUpload,
    isCustomColor,
  };
}
