import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  CheckCheck,
  ImagePlus,
  Loader2,
  Palette,
  RotateCcw,
  SlidersHorizontal,
} from 'lucide-react';
import { getInMemoryToken } from '../lib/api';
import {
  isValidWallpaperUploadUrl,
  parseChatWallpaper,
  QUICK_CUSTOM_HEX_SWATCHES,
  resolveWallpaperLayers,
  serializeChatWallpaper,
  WALLPAPER_PATTERN_OPTIONS,
  WALLPAPER_PRESETS,
  type WallpaperCategory,
  type WallpaperConfig,
  type WallpaperPatternId,
} from '../lib/wallpapers';
import type { ThemeMode } from '../types/chatflow';

type GalleryFilter = 'all' | WallpaperCategory;

interface ChatWallpaperPanelProps {
  value: string;
  theme: ThemeMode;
  onSelectWallpaper: (nextValue: string) => Promise<void> | void;
  onWallpaperUploaded?: (nextValue: string) => void;
  onNotify?: (notice: { title: string; body: string; tone?: 'info' | 'error' | 'success' }) => void;
}

function resolveThemeMode(theme: ThemeMode): 'light' | 'dark' {
  if (theme === 'light' || theme === 'dark') return theme;
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  }
  return 'dark';
}

export const ChatWallpaperPanel: React.FC<ChatWallpaperPanelProps> = ({
  value,
  theme,
  onSelectWallpaper,
  onWallpaperUploaded,
  onNotify,
}) => {
  const resolvedTheme = resolveThemeMode(theme);
  const committedConfig = useMemo(() => parseChatWallpaper(value), [value]);

  const [draftConfig, setDraftConfig] = useState<WallpaperConfig>(committedConfig);
  const [filter, setFilter] = useState<GalleryFilter>('all');
  const [hexInput, setHexInput] = useState<string>(() =>
    committedConfig.base.startsWith('solid:#') ? committedConfig.base.slice(6) : '#1E293B',
  );
  const [uploading, setUploading] = useState(false);
  const [saving, setSaving] = useState(false);
  const dimDebounceRef = useRef<number | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    setDraftConfig(committedConfig);
    if (committedConfig.base.startsWith('solid:#')) {
      setHexInput(committedConfig.base.slice(6));
    }
  }, [committedConfig]);

  useEffect(() => {
    return () => {
      if (dimDebounceRef.current !== null) {
        window.clearTimeout(dimDebounceRef.current);
      }
    };
  }, []);

  const draftSerialized = useMemo(() => serializeChatWallpaper(draftConfig), [draftConfig]);
  const previewLayers = useMemo(
    () => resolveWallpaperLayers(draftSerialized, resolvedTheme),
    [draftSerialized, resolvedTheme],
  );

  const commitConfig = async (nextConfig: WallpaperConfig) => {
    setDraftConfig(nextConfig);
    const serialized = serializeChatWallpaper(nextConfig);
    if (serialized === serializeChatWallpaper(committedConfig)) return;
    setSaving(true);
    try {
      await onSelectWallpaper(serialized);
    } finally {
      setSaving(false);
    }
  };

  const handleSelectPreset = (presetId: string, presetPattern?: WallpaperPatternId) => {
    const nextConfig: WallpaperConfig = {
      base: presetId,
      dim: draftConfig.dim,
      pattern: presetPattern ?? (draftConfig.pattern === 'none' ? 'none' : draftConfig.pattern),
    };
    void commitConfig(nextConfig);
  };

  const handleApplyHex = (candidateHex: string) => {
    const normalized = candidateHex.trim().startsWith('#') ? candidateHex.trim() : `#${candidateHex.trim()}`;
    if (!/^#[0-9a-fA-F]{6}$/.test(normalized)) {
      onNotify?.({
        title: 'Invalid color code',
        body: 'Enter a valid 6-digit hex color such as #1E293B.',
        tone: 'error',
      });
      return;
    }
    const upper = normalized.toUpperCase();
    setHexInput(upper);
    void commitConfig({
      base: `solid:${upper}`,
      dim: draftConfig.dim,
      pattern: draftConfig.pattern,
    });
  };

  const handleDimChange = (nextDim: number) => {
    const clamped = Math.min(75, Math.max(0, Math.round(nextDim)));
    const nextConfig: WallpaperConfig = { ...draftConfig, dim: clamped };
    setDraftConfig(nextConfig);

    if (dimDebounceRef.current !== null) {
      window.clearTimeout(dimDebounceRef.current);
    }
    dimDebounceRef.current = window.setTimeout(() => {
      void commitConfig(nextConfig);
    }, 220);
  };

  const handlePatternChange = (nextPattern: WallpaperPatternId) => {
    void commitConfig({ ...draftConfig, pattern: nextPattern });
  };

  const handleCustomUpload = async (file: File | undefined) => {
    if (!file) return;
    setUploading(true);
    try {
      const form = new FormData();
      form.append('wallpaper', file);
      const token = getInMemoryToken();
      const res = await fetch('/api/v1/users/me/wallpaper', {
        method: 'POST',
        headers: {
          'X-Requested-With': 'ChatFlow',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        credentials: 'include',
        body: form,
      });
      const data = (await res.json()) as { wallpaperUrl?: string; chatWallpaper?: string; error?: string };
      if (!res.ok || !data.chatWallpaper) {
        throw new Error(data.error || 'Wallpaper upload failed');
      }
      const nextParsed = parseChatWallpaper(data.chatWallpaper);
      setDraftConfig(nextParsed);
      if (onWallpaperUploaded) {
        onWallpaperUploaded(data.chatWallpaper);
      } else {
        await onSelectWallpaper(data.chatWallpaper);
      }
      onNotify?.({
        title: 'Wallpaper uploaded',
        body: 'Your custom background is active across conversations.',
        tone: 'success',
      });
    } catch (err) {
      onNotify?.({
        title: 'Upload failed',
        body: err instanceof Error ? err.message : 'Choose a valid PNG, JPG, or WebP image under 5 MB.',
        tone: 'error',
      });
    } finally {
      setUploading(false);
      if (fileInputRef.current) {
        fileInputRef.current.value = '';
      }
    }
  };

  const filteredPresets = useMemo(() => {
    if (filter === 'all') return WALLPAPER_PRESETS;
    return WALLPAPER_PRESETS.filter((p) => p.category === filter);
  }, [filter]);

  const isDefaultActive = draftConfig.base === 'default' && draftConfig.dim === 0 && draftConfig.pattern === 'none';
  const hasUploadedPhoto = isValidWallpaperUploadUrl(draftConfig.base);

  return (
    <section aria-label="Chat Wallpaper Personalization" className="space-y-5">
      {/* Header row */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="font-display text-base font-semibold text-neutral-900 dark:text-neutral-100">
            Chat Wallpaper
          </h2>
          <p className="mt-0.5 text-xs text-neutral-500 dark:text-neutral-400">
            Personalize your message canvas with curated textures, palettes, vector patterns, or your own photo.
          </p>
        </div>

        <button
          type="button"
          disabled={isDefaultActive || saving}
          onClick={() => void commitConfig({ base: 'default', dim: 0, pattern: 'none' })}
          className="inline-flex items-center gap-1.5 rounded-lg border border-neutral-200 dark:border-neutral-800 px-3 py-1.5 text-xs font-medium text-neutral-700 dark:text-neutral-200 hover:border-[#FF6B35] hover:text-[#FF6B35] disabled:opacity-40 disabled:pointer-events-none whitespace-nowrap shrink-0 transition-colors"
        >
          <RotateCcw className="h-3.5 w-3.5" />
          <span>Reset to Default</span>
        </button>
      </div>

      {/* Live Mini Conversation Preview */}
      <div className="overflow-hidden rounded-xl border border-neutral-200 dark:border-neutral-800">
        <div className="flex items-center justify-between border-b border-neutral-200 dark:border-neutral-800 bg-white dark:bg-[#161616] px-4 py-2.5">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-[#FF6B35]/15 text-[11px] font-display font-semibold text-[#FF6B35]">
              ER
            </div>
            <div className="min-w-0">
              <p className="truncate text-xs font-semibold text-neutral-900 dark:text-neutral-100">Elena Rostova</p>
              <p className="text-[11px] text-emerald-600 dark:text-emerald-400">Online</p>
            </div>
          </div>
          <div className="flex items-center gap-2 text-[11px] font-mono text-neutral-500 dark:text-neutral-400 tabular-nums shrink-0">
            <span>{previewLayers.label}</span>
            {draftConfig.dim > 0 && <span>· {draftConfig.dim}% dim</span>}
          </div>
        </div>

        <div
          data-testid="wallpaper-live-preview"
          className="relative h-48 overflow-hidden px-4 py-3.5 flex flex-col justify-between"
        >
          {/* Base wallpaper layer */}
          <div className="pointer-events-none absolute inset-0" style={previewLayers.baseStyle} />
          {/* Pattern overlay layer */}
          {previewLayers.patternStyle && (
            <div className="pointer-events-none absolute inset-0" style={previewLayers.patternStyle} />
          )}
          {/* Contrast dim scrim layer */}
          {previewLayers.dimOpacity > 0 && (
            <div
              className="pointer-events-none absolute inset-0 bg-black"
              style={{ opacity: previewLayers.dimOpacity }}
            />
          )}

          {/* Sample conversation bubbles */}
          <div className="relative z-10 flex justify-center">
            <span className="rounded-md border border-neutral-200/90 dark:border-neutral-800 bg-white/92 dark:bg-[#181818]/92 px-2.5 py-0.5 text-[10px] font-medium text-neutral-600 dark:text-neutral-300">
              Today
            </span>
          </div>

          <div className="relative z-10 space-y-2">
            <div className="flex justify-start">
              <div className="max-w-[78%] rounded-xl border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-[#181818] px-3 py-2 text-xs text-neutral-900 dark:text-neutral-100">
                <p>Hey! Just wrapped the sprint notes for tomorrow.</p>
                <p className="mt-0.5 text-right font-mono text-[10px] tabular-nums text-neutral-400">09:41 AM</p>
              </div>
            </div>

            <div className="flex justify-end">
              <div className="max-w-[78%] rounded-xl border border-[#FF6B35] bg-[#FF6B35] px-3 py-2 text-xs text-white">
                <p>Looks super crisp — reading this right now.</p>
                <div className="mt-0.5 flex items-center justify-end gap-1 font-mono text-[10px] tabular-nums text-white/85">
                  <span>09:42 AM</span>
                  <CheckCheck className="h-3 w-3" />
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* Category Filter Tabs + Upload CTA */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div
          role="tablist"
          aria-label="Wallpaper categories"
          className="inline-flex rounded-lg border border-neutral-200 dark:border-neutral-800 bg-neutral-100/80 dark:bg-[#161616] p-1 gap-1"
        >
          {(
            [
              { id: 'all', label: 'All' },
              { id: 'texture', label: 'Textures' },
              { id: 'solid', label: 'Solids' },
              { id: 'pattern', label: 'Patterns' },
            ] as const
          ).map((tab) => {
            const active = filter === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => setFilter(tab.id)}
                className={`rounded-md px-3 py-1.5 text-xs font-medium whitespace-nowrap shrink-0 transition-colors ${
                  active
                    ? 'bg-white dark:bg-[#242424] text-neutral-900 dark:text-neutral-100 border border-neutral-200/80 dark:border-neutral-700'
                    : 'text-neutral-600 dark:text-neutral-400 hover:text-neutral-900 dark:hover:text-neutral-200'
                }`}
              >
                {tab.label}
              </button>
            );
          })}
        </div>

        <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg bg-[#FF6B35] px-3.5 py-2 text-xs font-medium text-white hover:bg-[#e85a26] whitespace-nowrap shrink-0 transition-colors">
          {uploading ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <ImagePlus className="h-3.5 w-3.5" />}
          <span>{uploading ? 'Uploading...' : 'Upload Image'}</span>
          <input
            ref={fileInputRef}
            type="file"
            accept="image/png,image/jpeg,image/webp"
            aria-label="Upload custom wallpaper image"
            disabled={uploading}
            className="hidden"
            onChange={(e) => void handleCustomUpload(e.target.files?.[0])}
          />
        </label>
      </div>

      {/* Curated Presets & Uploaded Photo Grid */}
      <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-3">
        {hasUploadedPhoto && (
          <button
            type="button"
            aria-pressed={true}
            onClick={() => void commitConfig({ ...draftConfig })}
            className="group relative overflow-hidden rounded-xl border border-[#FF6B35] ring-2 ring-[#FF6B35]/25 text-left"
          >
            <div className="relative h-20 w-full bg-[#141414]">
              <img
                src={draftConfig.base}
                alt="Custom uploaded wallpaper"
                className="h-full w-full object-cover"
              />
              <span className="absolute top-2 right-2 flex h-5 w-5 items-center justify-center rounded-full bg-[#FF6B35] text-white">
                <Check className="h-3 w-3" />
              </span>
            </div>
            <div className="bg-white dark:bg-[#161616] px-2.5 py-2">
              <p className="truncate text-xs font-medium text-neutral-900 dark:text-neutral-100">Uploaded Photo</p>
              <p className="truncate text-[10px] text-neutral-500">Personal image</p>
            </div>
          </button>
        )}

        {filteredPresets.map((preset) => {
          const isSelected = draftConfig.base === preset.id;
          const tileLayers = resolveWallpaperLayers(preset.id, resolvedTheme);
          return (
            <button
              key={preset.id}
              type="button"
              aria-pressed={isSelected}
              onClick={() => handleSelectPreset(preset.id, preset.pattern)}
              className={`group relative overflow-hidden rounded-xl border text-left transition-colors ${
                isSelected
                  ? 'border-[#FF6B35] ring-2 ring-[#FF6B35]/25'
                  : 'border-neutral-200 dark:border-neutral-800 hover:border-neutral-300 dark:hover:border-neutral-700'
              }`}
            >
              <div className="relative h-20 w-full overflow-hidden">
                {preset.imageSrc ? (
                  <img src={preset.imageSrc} alt={preset.label} className="h-full w-full object-cover" />
                ) : (
                  <div className="h-full w-full" style={tileLayers.baseStyle} />
                )}
                {tileLayers.patternStyle && (
                  <div className="pointer-events-none absolute inset-0" style={tileLayers.patternStyle} />
                )}
                {isSelected && (
                  <span className="absolute top-2 right-2 flex h-5 w-5 items-center justify-center rounded-full bg-[#FF6B35] text-white">
                    <Check className="h-3 w-3" />
                  </span>
                )}
              </div>
              <div className="bg-white dark:bg-[#161616] px-2.5 py-2">
                <p className="truncate text-xs font-medium text-neutral-900 dark:text-neutral-100">{preset.label}</p>
                <p className="truncate text-[10px] text-neutral-500 dark:text-neutral-400">{preset.description}</p>
              </div>
            </button>
          );
        })}
      </div>

      {/* Custom Color & Overlay Fine-Tuning */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        {/* Custom Solid Hex Color */}
        <div className="rounded-xl border border-neutral-200 dark:border-neutral-800 bg-neutral-50/60 dark:bg-[#141414] p-4 space-y-3">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <Palette className="h-4 w-4 text-[#FF6B35]" />
              <h3 className="font-display text-xs font-semibold text-neutral-900 dark:text-neutral-100">
                Custom Solid Color
              </h3>
            </div>
            <span className="font-mono text-[11px] text-neutral-500 uppercase">{hexInput}</span>
          </div>

          <div className="flex items-center gap-2">
            <input
              type="color"
              aria-label="Pick custom wallpaper color"
              value={/^#[0-9a-fA-F]{6}$/.test(hexInput) ? hexInput : '#1E293B'}
              onChange={(e) => {
                const next = e.target.value.toUpperCase();
                setHexInput(next);
                setDraftConfig((prev) => ({ ...prev, base: `solid:${next}` }));
              }}
              className="h-9 w-11 shrink-0 cursor-pointer rounded-lg border border-neutral-200 dark:border-neutral-700 bg-transparent p-0.5"
            />
            <input
              type="text"
              aria-label="Custom wallpaper hex code"
              value={hexInput}
              maxLength={7}
              onChange={(e) => setHexInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  handleApplyHex(hexInput);
                }
              }}
              placeholder="#1E293B"
              className="min-w-0 flex-1 rounded-lg border border-neutral-200 dark:border-neutral-700 bg-white dark:bg-[#101010] px-2.5 py-2 text-xs font-mono text-neutral-900 dark:text-neutral-100 focus:border-[#FF6B35] focus:outline-none"
            />
            <button
              type="button"
              onClick={() => handleApplyHex(hexInput)}
              className="rounded-lg bg-neutral-900 dark:bg-white px-3 py-2 text-xs font-medium text-white dark:text-neutral-900 hover:opacity-90 whitespace-nowrap shrink-0"
            >
              Apply
            </button>
          </div>

          <div className="flex flex-wrap items-center gap-2 pt-0.5">
            {QUICK_CUSTOM_HEX_SWATCHES.map((swatch) => {
              const active = draftConfig.base === `solid:${swatch.toUpperCase()}`;
              return (
                <button
                  key={swatch}
                  type="button"
                  title={`Apply ${swatch}`}
                  aria-label={`Apply color ${swatch}`}
                  onClick={() => handleApplyHex(swatch)}
                  style={{ backgroundColor: swatch }}
                  className={`h-6 w-6 rounded-md border transition-transform hover:scale-105 ${
                    active
                      ? 'border-[#FF6B35] ring-2 ring-[#FF6B35]/35'
                      : 'border-neutral-300 dark:border-neutral-700'
                  }`}
                />
              );
            })}
          </div>
        </div>

        {/* Contrast Dimming & Vector Pattern Overlay */}
        <div className="rounded-xl border border-neutral-200 dark:border-neutral-800 bg-neutral-50/60 dark:bg-[#141414] p-4 space-y-3.5">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <SlidersHorizontal className="h-4 w-4 text-[#FF6B35]" />
              <h3 className="font-display text-xs font-semibold text-neutral-900 dark:text-neutral-100">
                Contrast &amp; Pattern Overlay
              </h3>
            </div>
            <span className="font-mono text-[11px] tabular-nums text-neutral-500">
              {draftConfig.dim}% dim
            </span>
          </div>

          <div className="space-y-1.5">
            <div className="flex items-center justify-between text-[11px] text-neutral-600 dark:text-neutral-400">
              <label htmlFor="wallpaper-dim-slider">Background Dimming</label>
              <span className="font-mono tabular-nums">{draftConfig.dim}%</span>
            </div>
            <input
              id="wallpaper-dim-slider"
              type="range"
              min={0}
              max={75}
              step={5}
              value={draftConfig.dim}
              onChange={(e) => handleDimChange(Number(e.target.value))}
              className="w-full accent-[#FF6B35] cursor-pointer"
            />
          </div>

          <div className="space-y-1.5">
            <span className="block text-[11px] text-neutral-600 dark:text-neutral-400">Pattern Overlay</span>
            <div className="flex flex-wrap gap-1.5">
              {WALLPAPER_PATTERN_OPTIONS.map((opt) => {
                const active = draftConfig.pattern === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    aria-pressed={active}
                    onClick={() => handlePatternChange(opt.id)}
                    className={`rounded-lg border px-2.5 py-1.5 text-[11px] font-medium whitespace-nowrap shrink-0 transition-colors ${
                      active
                        ? 'border-[#FF6B35] bg-[#FF6B35]/12 text-[#FF6B35]'
                        : 'border-neutral-200 dark:border-neutral-800 bg-white dark:bg-[#181818] text-neutral-700 dark:text-neutral-300 hover:border-neutral-300 dark:hover:border-neutral-700'
                    }`}
                  >
                    {opt.label}
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      </div>
    </section>
  );
};
