/**
 * Export the current circular or linear plasmid map as a standalone SVG or high-DPI PNG image.
 *
 * Clones the live map SVG when visible (preserving exact zoom/layer state) and falls back to a
 * transient offscreen render when invoked from another tab (Sequence, Enzymes, Features, Primers,
 * History). All computed CSS/token styles are inlined so the exported file renders faithfully in
 * external viewers (Illustrator, Inkscape, PowerPoint, browsers) without external stylesheets.
 */
import type { EnzymeSite, Orf, PrimerBindingSite, SeqRecord } from '@hhereditas/core';
import { sanitizePlasmidName } from '@hhereditas/core';
import { CircularMap, LinearMap, type MapShowOptions } from '@hhereditas/viewer';
import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { platform } from '../platform';
import { enzymeAliases } from '../state/analysis';
import { useApp } from '../state/store';

export type MapExportFormat = 'png' | 'svg';

export interface MapExportFooter {
  title: string;
  subtitle: string;
}

export interface SerializeMapSvgOptions {
  /** Solid backdrop colour behind the map (defaults to resolved container background or #ffffff). */
  backgroundColor?: string;
  /** Optional centered footer text appended below the drawing (used for linear maps). */
  footer?: MapExportFooter;
}

export interface SerializedMapSvg {
  svg: string;
  width: number;
  height: number;
  backgroundColor: string;
}

export interface ExportMapOptions {
  format: MapExportFormat;
  record: SeqRecord;
  fileName?: string | null;
  mapMode: 'circular' | 'linear';
  enzymeSites: readonly EnzymeSite[];
  primerSites: readonly PrimerBindingSite[];
  orfs: readonly Orf[];
  show?: MapShowOptions;
  /** Container to search for an already-mounted map SVG before falling back to offscreen rendering. */
  container?: HTMLElement | null;
}

const SVG_NS = 'http://www.w3.org/2000/svg';
const XLINK_NS = 'http://www.w3.org/1999/xlink';
const XMLNS_NS = 'http://www.w3.org/2000/xmlns/';
const EXPORT_FONT_FALLBACK = 'Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif';
const OFFSCREEN_WIDTH = 1200;
const OFFSCREEN_HEIGHT = 900;
const FOOTER_HEIGHT = 52;

const PRESENTATION_PROPS = [
  'fill',
  'fill-opacity',
  'fill-rule',
  'stroke',
  'stroke-width',
  'stroke-opacity',
  'stroke-linecap',
  'stroke-linejoin',
  'stroke-dasharray',
  'stroke-dashoffset',
  'opacity',
  'visibility',
  'display',
] as const;

const TEXT_PROPS = [
  'font-family',
  'font-size',
  'font-weight',
  'font-style',
  'text-anchor',
  'dominant-baseline',
  'letter-spacing',
  'font-variant-numeric',
] as const;

const STOP_PROPS = ['stop-color', 'stop-opacity'] as const;

function isTransparent(color: string | null | undefined): boolean {
  if (!color) return true;
  const c = color.trim().toLowerCase();
  return c === 'transparent' || c === 'none' || c === 'rgba(0, 0, 0, 0)' || c === 'rgba(0,0,0,0)';
}

function resolveBackgroundColor(svg: SVGSVGElement): string {
  let el: Element | null = svg.parentElement;
  while (el) {
    const bg = getComputedStyle(el).backgroundColor;
    if (!isTransparent(bg)) return bg;
    el = el.parentElement;
  }
  const bodyBg = typeof document !== 'undefined' ? getComputedStyle(document.body).backgroundColor : '';
  return !isTransparent(bodyBg) ? bodyBg : '#ffffff';
}

function parseDimensions(svg: SVGSVGElement): { width: number; height: number } {
  const vb = svg.getAttribute('viewBox');
  if (vb) {
    const parts = vb
      .trim()
      .split(/[\s,]+/)
      .map(Number);
    if (parts.length === 4 && parts[2] > 0 && parts[3] > 0) {
      return { width: parts[2], height: parts[3] };
    }
  }
  const attrW = Number.parseFloat(svg.getAttribute('width') ?? '');
  const attrH = Number.parseFloat(svg.getAttribute('height') ?? '');
  if (attrW > 0 && attrH > 0) return { width: attrW, height: attrH };
  const rect = svg.getBoundingClientRect();
  return {
    width: Math.max(1, Math.round(rect.width) || OFFSCREEN_WIDTH),
    height: Math.max(1, Math.round(rect.height) || OFFSCREEN_HEIGHT),
  };
}

function inlineElementStyles(orig: Element, clone: Element) {
  const cs = getComputedStyle(orig);
  const tag = orig.tagName.toLowerCase();
  const styles: string[] = [];

  for (const prop of PRESENTATION_PROPS) {
    const v = cs.getPropertyValue(prop).trim();
    if (v) styles.push(`${prop}:${v}`);
  }

  if (tag === 'text' || tag === 'tspan' || tag === 'textpath') {
    for (const prop of TEXT_PROPS) {
      let v = cs.getPropertyValue(prop).trim();
      if (!v) continue;
      if (prop === 'font-family' && !v.toLowerCase().includes('sans-serif')) {
        v = `${v}, ${EXPORT_FONT_FALLBACK}`;
      }
      styles.push(`${prop}:${v}`);
    }
  }

  if (tag === 'stop') {
    for (const prop of STOP_PROPS) {
      const v = cs.getPropertyValue(prop).trim();
      if (v) styles.push(`${prop}:${v}`);
    }
  }

  if (styles.length > 0) {
    const existing = clone.getAttribute('style');
    clone.setAttribute('style', existing ? `${styles.join(';')};${existing}` : styles.join(';'));
  }

  // Keep xlink:href alongside SVG2 href on <textPath> / <use> for Illustrator & Inkscape compatibility.
  if (tag === 'textpath' || tag === 'use') {
    const href = clone.getAttribute('href') ?? orig.getAttribute('href');
    if (href) {
      clone.setAttribute('href', href);
      clone.setAttributeNS(XLINK_NS, 'xlink:href', href);
    }
  }

  clone.removeAttribute('class');
}

/**
 * Clone a mounted map `<svg>` and inline all computed CSS styles so it renders identically as a
 * standalone `.svg` file or when rasterized to `.png`.
 */
export function serializeMapSvg(svg: SVGSVGElement, options: SerializeMapSvgOptions = {}): SerializedMapSvg {
  const { width, height: baseHeight } = parseDimensions(svg);
  const footer = options.footer;
  const height = footer ? baseHeight + FOOTER_HEIGHT : baseHeight;
  const backgroundColor = options.backgroundColor ?? resolveBackgroundColor(svg);

  const clone = svg.cloneNode(true) as SVGSVGElement;
  clone.setAttribute('xmlns', SVG_NS);
  clone.setAttributeNS(XMLNS_NS, 'xmlns:xlink', XLINK_NS);
  clone.setAttribute('width', String(width));
  clone.setAttribute('height', String(height));
  clone.setAttribute('viewBox', `0 0 ${width} ${height}`);
  clone.removeAttribute('class');
  clone.removeAttribute('aria-hidden');
  clone.removeAttribute('data-testid');

  const rawFont = getComputedStyle(svg).fontFamily;
  const fontFamily =
    rawFont && !rawFont.includes('depends on user agent')
      ? `${rawFont}, ${EXPORT_FONT_FALLBACK}`
      : EXPORT_FONT_FALLBACK;
  clone.setAttribute('style', `font-family:${fontFamily};background:${backgroundColor}`);

  const origNodes = Array.from(svg.querySelectorAll('*'));
  const cloneNodes = Array.from(clone.querySelectorAll('*'));
  const count = Math.min(origNodes.length, cloneNodes.length);
  for (let i = 0; i < count; i++) {
    inlineElementStyles(origNodes[i], cloneNodes[i]);
  }

  // Solid background rect behind all map layers.
  const bgRect = document.createElementNS(SVG_NS, 'rect');
  bgRect.setAttribute('x', '0');
  bgRect.setAttribute('y', '0');
  bgRect.setAttribute('width', String(width));
  bgRect.setAttribute('height', String(height));
  bgRect.setAttribute('fill', backgroundColor);
  clone.insertBefore(bgRect, clone.firstChild);

  if (footer) {
    const fg = getComputedStyle(svg).color || '#1f2937';
    const g = document.createElementNS(SVG_NS, 'g');
    const titleEl = document.createElementNS(SVG_NS, 'text');
    titleEl.setAttribute('x', String(width / 2));
    titleEl.setAttribute('y', String(baseHeight + 22));
    titleEl.setAttribute('text-anchor', 'middle');
    titleEl.setAttribute('fill', fg);
    titleEl.setAttribute('style', `font-family:${fontFamily};font-size:15px;font-weight:600;text-anchor:middle;fill:${fg}`);
    titleEl.textContent = footer.title;

    const subEl = document.createElementNS(SVG_NS, 'text');
    subEl.setAttribute('x', String(width / 2));
    subEl.setAttribute('y', String(baseHeight + 40));
    subEl.setAttribute('text-anchor', 'middle');
    subEl.setAttribute('fill', '#526058');
    subEl.setAttribute('style', `font-family:${fontFamily};font-size:12px;font-weight:400;text-anchor:middle;fill:#526058`);
    subEl.textContent = footer.subtitle;

    g.appendChild(titleEl);
    g.appendChild(subEl);
    clone.appendChild(g);
  }

  const serialized = new XMLSerializer().serializeToString(clone);
  const xml = serialized.startsWith('<?xml') ? serialized : `<?xml version="1.0" encoding="UTF-8"?>\n${serialized}`;
  return { svg: xml, width, height, backgroundColor };
}

/** Rasterize a standalone SVG string onto a high-DPI canvas and return PNG bytes. */
export async function svgToPngBytes(serialized: SerializedMapSvg): Promise<Uint8Array> {
  const { svg, width, height, backgroundColor } = serialized;
  const maxDim = Math.max(width, height, 1);
  const idealScale = Math.max(2, Math.min(3, Math.ceil(2400 / maxDim)));
  const scale = Math.min(idealScale, 4096 / maxDim);
  const outW = Math.max(1, Math.round(width * scale));
  const outH = Math.max(1, Math.round(height * scale));

  const img = await new Promise<HTMLImageElement>((resolve, reject) => {
    const el = new Image();
    el.onload = () => resolve(el);
    el.onerror = () => reject(new Error('Failed to rasterize SVG map image'));
    el.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
  });

  const canvas = document.createElement('canvas');
  canvas.width = outW;
  canvas.height = outH;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Could not acquire 2D canvas context');
  ctx.fillStyle = backgroundColor;
  ctx.fillRect(0, 0, outW, outH);
  ctx.scale(scale, scale);
  ctx.drawImage(img, 0, 0, width, height);

  const blob = await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('Failed to encode PNG image'))), 'image/png');
  });
  return new Uint8Array(await blob.arrayBuffer());
}

function findMountedMapSvg(container: HTMLElement | null | undefined, mapMode: 'circular' | 'linear'): SVGSVGElement | null {
  const root: ParentNode = container ?? document;
  if (mapMode === 'circular') {
    const circular = root.querySelector<SVGSVGElement>('[data-testid="circular-map-svg"]');
    if (circular) return circular;
  }
  const linear = root.querySelector<SVGSVGElement>('[data-testid="linear-map"] svg');
  if (linear) return linear;
  return root.querySelector<SVGSVGElement>('[data-testid="circular-map-svg"]');
}

function waitFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

async function captureOffscreenMapSvg(options: ExportMapOptions): Promise<SerializedMapSvg> {
  const host = document.createElement('div');
  host.style.position = 'fixed';
  host.style.left = '-10000px';
  host.style.top = '0';
  host.style.width = `${OFFSCREEN_WIDTH}px`;
  host.style.height = `${OFFSCREEN_HEIGHT}px`;
  host.style.background = '#ffffff';
  host.style.pointerEvents = 'none';
  host.style.visibility = 'hidden';
  document.body.appendChild(host);

  const root = createRoot(host);
  try {
    const element =
      options.mapMode === 'circular'
        ? createElement(CircularMap, {
            record: options.record,
            enzymeSites: options.enzymeSites,
            enzymeAliases: enzymeAliases(),
            primerSites: options.primerSites,
            orfs: options.orfs,
            selection: null,
            show: options.show,
          })
        : createElement(LinearMap, {
            record: options.record,
            enzymeSites: options.enzymeSites,
            primerSites: options.primerSites,
            orfs: options.orfs,
            selection: null,
            show: options.show,
            animateAlignments: false,
          });

    root.render(element);
    await waitFrame();
    await waitFrame();

    const svg = findMountedMapSvg(host, options.mapMode);
    if (!svg) throw new Error('Map could not be rendered for export');

    const footer =
      options.mapMode === 'linear'
        ? {
            title: options.record.name || 'Untitled',
            subtitle: `${options.record.seq.length.toLocaleString('en-US')} bp`,
          }
        : undefined;
    return serializeMapSvg(svg, { backgroundColor: '#ffffff', footer });
  } finally {
    root.unmount();
    host.remove();
  }
}

/** Default safe file name for a map image export. */
export function defaultMapFileName(name: string, format: MapExportFormat): string {
  const withoutSeqExt = name.replace(/\.(?:dna|gb|gbk|genbank|gbff|ape|fa|fasta|fas|fna|ffn)$/i, '');
  const stem = sanitizePlasmidName(withoutSeqExt);
  return `${stem}.${format}`;
}

/** Export the plasmid map as `.png` or `.svg` using the host's native save dialog / download. */
export async function exportMapImage(options: ExportMapOptions): Promise<boolean> {
  const app = useApp.getState();
  try {
    const mounted = findMountedMapSvg(options.container, options.mapMode);
    const footer =
      options.mapMode === 'linear'
        ? {
            title: options.record.name || 'Untitled',
            subtitle: `${options.record.seq.length.toLocaleString('en-US')} bp`,
          }
        : undefined;

    const serialized = mounted
      ? serializeMapSvg(mounted, { footer })
      : await captureOffscreenMapSvg(options);

    const baseName = options.fileName ?? options.record.name;
    const defaultName = defaultMapFileName(baseName, options.format);
    const data = options.format === 'svg' ? serialized.svg : await svgToPngBytes(serialized);

    const savedName = await platform.saveExportedFile({
      defaultName,
      filterName: options.format === 'svg' ? 'SVG Vector Image' : 'PNG Image',
      extension: options.format,
      mimeType: options.format === 'svg' ? 'image/svg+xml;charset=utf-8' : 'image/png',
      data,
    });
    if (!savedName) return false;

    const verb = platform.kind === 'tauri' ? 'Exported' : 'Downloaded';
    app.flash(`${verb} ${savedName}`);
    return true;
  } catch (e) {
    app.flash(`Could not export map: ${e instanceof Error ? e.message : String(e)}`, 'error');
    return false;
  }
}
