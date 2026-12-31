/**
 * CircularMap: the plasmid map, the signature view of HHereditas.
 *
 * Presentational: data and selection come in as props, user intent goes out through
 * callbacks. Works uncontrolled too (omit `selection` and it keeps its own).
 * Layout is memoized in three stages (see layout.ts) and the expensive layers are memoized
 * components, so hover and selection changes only re-render small overlays.
 */
import type { EnzymeSite, Orf, PrimerBindingSite, Range, SeqRecord, Topology } from '@hhereditas/core';
import {
  MAX_PLASMID_NAME_LENGTH,
  featureLength,
  mod,
  normalizeRange,
  sanitizePlasmidName,
  validatePlasmidName,
} from '@hhereditas/core';
import {
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  memo,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { labelColorOnFill } from '../linear/labelColor';
import { formatBp, formatInt, formatPosition } from '../common/format';
import { type ElementSize, useElementSize } from '../common/useElementSize';
import {
  type SequenceSelection,
  caretAt,
  hasSelectedBases,
  selectBetween,
  selectRange,
  selectionAnchor,
} from '../selection';
import styles from './CircularMap.module.css';
import {
  angleDelta,
  angleToGap,
  arcPath,
  cartesianToPolar,
  degreesPerBase,
  polarToCartesian,
  positionToAngle,
  radialLinePath,
  wedgePath,
} from './geometry';
import { type HitResult, hitKey, hitTest, hitToTarget } from './hitTest';
import {
  type LabelPlacement,
  type LabelTone,
  type MapGeometry,
  buildMapModel,
  computeGeometry,
  placeLabels,
} from './layout';
import { type TextMeasurer, createCanvasMeasurer } from './measure';
import type { FeatureClickInfo, MapShowOptions, MapTarget } from './types';

export interface CircularMapProps {
  record: SeqRecord;
  /** Sites to draw (already filtered by the app): every one given is shown. */
  enzymeSites?: readonly EnzymeSite[];
  /** Names of the enzymes that share each enzyme's site and cut (see MapModelInput.enzymeAliases). */
  enzymeAliases?: ReadonlyMap<string, readonly string[]>;
  /** Primer binding sites; names come from record.primers (matched by primerId). */
  primerSites?: readonly PrimerBindingSite[];
  orfs?: readonly Orf[];
  /** Controlled selection (null = nothing selected). Omit (undefined) to let the map keep its own. */
  selection?: SequenceSelection | null;
  onSelectionChange?: (selection: SequenceSelection | null) => void;
  /** Feature to emphasise, e.g. hovered in the sidebar. */
  highlightedFeatureId?: string | null;
  /** Multiple features selected (e.g. via Ctrl+Click). */
  selectedFeatureIds?: readonly string[];
  onFeatureClick?: (featureId: string, info: FeatureClickInfo) => void;
  onFeatureHover?: (featureId: string | null) => void;
  onEnzymeClick?: (site: EnzymeSite) => void;
  onPrimerClick?: (primerId: string, info: FeatureClickInfo) => void;
  onContextMenu?: (target: MapTarget, event: ReactMouseEvent) => void;
  /** Called when the user renames the plasmid from the centre of the map. Return false to keep editing open. */
  onRename?: (name: string) => void | boolean | Promise<void | boolean>;
  /** Custom validator for the inline centre name editor (defaults to validatePlasmidName). */
  validateName?: (name: string) => { valid: boolean; message?: string };
  /** Layers to draw; each defaults to visible when its data is given. */
  show?: MapShowOptions;
  className?: string;
  /** Map rotation in degrees, clockwise; 0 (default) puts the origin at 12 o'clock. */
  rotation?: number;
}

const EMPTY: readonly never[] = [];
/** Pointer travel (px) before a press in the ring becomes a drag selection. */
const DRAG_THRESHOLD = 3;
/**
 * Maps with more annotations than this follow a live resize lazily: their drawing is scaled
 * while the container keeps changing size and laid out again once it settles (re-rendering
 * thousands of paths on every resize step would make resizing stutter).
 */
const HEAVY_ITEMS = 800;
/** Quiet time (ms) after the last size change before a heavy map is laid out again. */
const RESIZE_SETTLE_MS = 150;

/**
 * Size to lay the map out at. Light maps follow the container immediately; heavy ones keep
 * their last layout size until the container has stopped changing for RESIZE_SETTLE_MS.
 */
function useLayoutSize(size: ElementSize, lazy: boolean): ElementSize {
  const [settled, setSettled] = useState<ElementSize | null>(null);
  useEffect(() => {
    if (!lazy) {
      // Forget it, so a map that becomes heavy later starts from its current size.
      if (settled) setSettled(null);
      return;
    }
    if (settled === size) return;
    if (!isUsableSize(settled)) {
      setSettled(size); // first layout: no delay
      return;
    }
    const timer = setTimeout(() => setSettled(size), RESIZE_SETTLE_MS);
    return () => clearTimeout(timer);
  }, [lazy, size, settled]);
  return lazy && isUsableSize(settled) ? settled : size;
}

function isUsableSize(s: ElementSize | null): s is ElementSize {
  return !!s && s.width > 0 && s.height > 0;
}

function sameSelection(a: SequenceSelection | null, b: SequenceSelection | null): boolean {
  if (!a || !b) return a === b;
  return a.caret === b.caret && a.range.start === b.range.start && a.range.end === b.range.end;
}

function cn(...parts: Array<string | false | null | undefined>): string {
  return parts.filter(Boolean).join(' ');
}

function resolveUiFont(): string {
  if (typeof document === 'undefined') return 'system-ui, sans-serif';
  const v = getComputedStyle(document.documentElement).getPropertyValue('--hh-font-ui').trim();
  return v || 'system-ui, sans-serif';
}

/** Re-measure text once web fonts have loaded (Inter is bundled but loads asynchronously). */
function useFontEpoch(): number {
  const [epoch, setEpoch] = useState(0);
  useEffect(() => {
    const fonts = typeof document !== 'undefined' ? document.fonts : undefined;
    if (!fonts) return;
    let alive = true;
    const bump = () => alive && setEpoch((e) => e + 1);
    void fonts.ready.then(bump);
    fonts.addEventListener?.('loadingdone', bump);
    return () => {
      alive = false;
      fonts.removeEventListener?.('loadingdone', bump);
    };
  }, []);
  return epoch;
}

/** 1-based inclusive display of a range: "1,234..2,345" (wrapping ranges: "3,901..120"). */
export function formatRangeText(r: Range, length: number): string {
  if (r.end <= r.start) return formatPosition(r.start);
  const last = length > 0 ? mod(r.end - 1, length) : r.end - 1;
  return `${formatPosition(r.start)}..${formatPosition(last)}`;
}

function strandText(strand: number): string {
  return strand === 1 ? 'Forward' : strand === -1 ? 'Reverse' : 'No strand';
}

/** Smallest arc (circular) or span (linear) covering two ranges. */
export function coverRanges(a: Range, b: Range, length: number, topology: Topology): Range {
  if (topology === 'linear' || length <= 0) {
    return { start: Math.min(a.start, b.start), end: Math.max(a.end, b.end) };
  }
  const arcs = [normalizeRange(a, length, topology), normalizeRange(b, length, topology)];
  const covered = (p: number) =>
    arcs.some((r) => {
      if (r.end - r.start >= length) return true;
      const x = mod(p - r.start, length);
      return x < r.end - r.start;
    });
  const points = [...new Set(arcs.flatMap((r) => [mod(r.start, length), mod(r.end, length)]))].sort((x, y) => x - y);
  let bestGap: { start: number; len: number } | null = null;
  for (let i = 0; i < points.length; i++) {
    const s = points[i];
    const e = i + 1 < points.length ? points[i + 1] : points[0] + length;
    const len = e - s;
    if (len <= 0) continue;
    if (!covered(s + len / 2) && (!bestGap || len > bestGap.len)) bestGap = { start: s, len };
  }
  if (!bestGap) return { start: arcs[0].start, end: arcs[0].start + length };
  const start = mod(bestGap.start + bestGap.len, length);
  return { start, end: start + (length - bestGap.len) };
}

/**
 * Circular molecules: signed travel (bases) from the selection anchor to `gap` when the
 * selection is extended there (shift+click / shift+drag). The selection keeps its direction
 * unless the new end is much closer the other way round; with only a caret, the shorter arc wins.
 */
export function extendOffset(current: SequenceSelection | null, anchor: number, gap: number, length: number): number {
  if (length <= 0) return 0;
  let dc = 0;
  if (current && current.range.end > current.range.start) {
    const len = Math.min(length, current.range.end - current.range.start);
    const caretAtEnd = mod(current.caret, length) === mod(current.range.end, length);
    dc = caretAtEnd ? len : -len;
  }
  const fwd = mod(gap - anchor, length);
  if (fwd === 0) return Math.abs(dc) >= length ? dc : 0;
  const back = fwd - length;
  return Math.abs(fwd - dc) <= Math.abs(back - dc) ? fwd : back;
}

/** Selection between an anchor and a signed travel on a circular molecule. */
export function selectionFromOffset(anchor: number, offset: number, length: number): SequenceSelection {
  const n = Math.round(offset);
  if (n === 0 || length <= 0) return caretAt(anchor);
  if (Math.abs(n) >= length) return { range: { start: anchor, end: anchor + length }, caret: anchor };
  return selectBetween(anchor, mod(anchor + n, length), length, 'circular', n > 0);
}

/** Extend a selection to cover `gap` (shift+click on the ring). */
function extendToGap(current: SequenceSelection, gap: number, length: number, topology: Topology): SequenceSelection {
  const anchor = selectionAnchor(current, length, topology);
  if (topology === 'linear') return selectBetween(anchor, gap, length, topology);
  return selectionFromOffset(anchor, extendOffset(current, anchor, gap, length), length);
}

interface Press {
  pointerId: number;
  startX: number;
  startY: number;
  /** The press can turn into a drag selection (in the ring area, not on an outside label). */
  draggable: boolean;
  dragging: boolean;
  anchor: number;
  /** Circular: signed bases travelled from the anchor, tracked cumulatively across the origin. */
  offset: number;
  /** Linear: current head gap. */
  head: number;
  lastAngle: number;
}

export function CircularMap(props: CircularMapProps) {
  const {
    record,
    enzymeSites = EMPTY,
    enzymeAliases,
    primerSites = EMPTY,
    orfs = EMPTY,
    selection,
    onSelectionChange,
    highlightedFeatureId = null,
    selectedFeatureIds,
    onFeatureClick,
    onFeatureHover,
    onEnzymeClick,
    onPrimerClick,
    onContextMenu,
    onRename,
    validateName,
    show,
    className,
    rotation = 0,
  } = props;

  const containerRef = useRef<HTMLDivElement>(null);
  const svgRef = useRef<SVGSVGElement>(null);
  const tooltipRef = useRef<HTMLDivElement>(null);
  const containerSize = useElementSize(containerRef);
  const idPrefix = `hhcm${useId().replace(/[^a-zA-Z0-9_-]/g, '')}-`;

  // Uncontrolled fallback.
  const [ownSelection, setOwnSelection] = useState<SequenceSelection | null>(null);
  const sel = selection !== undefined ? selection : ownSelection;
  const selRef = useRef(sel);
  selRef.current = sel;

  const fontEpoch = useFontEpoch();
  const measure = useMemo<TextMeasurer>(() => {
    void fontEpoch; // new measurer (empty cache) once fonts are ready
    return createCanvasMeasurer(resolveUiFont());
  }, [fontEpoch]);

  const showFeatures = show?.features !== false;
  const showEnzymes = show?.enzymes !== false;
  const showPrimers = show?.primers !== false;
  const showOrfs = show?.orfs !== false;
  const showAlignments = show?.alignments !== false;
  const showLengths = Boolean(show?.lengths);
  const showPrimerLocations = Boolean(show?.primerLocations);

  const model = useMemo(
    () =>
      buildMapModel({
        record,
        enzymeSites,
        enzymeAliases,
        primerSites,
        orfs,
        layers: {
          features: showFeatures,
          enzymes: showEnzymes,
          primers: showPrimers,
          orfs: showOrfs,
          lengths: showLengths,
          primerLocations: showPrimerLocations,
        },
      }),
    [record, enzymeSites, enzymeAliases, primerSites, orfs, showFeatures, showEnzymes, showPrimers, showOrfs, showLengths, showPrimerLocations],
  );

  const heavy = model.features.length + model.enzymes.length + model.primers.length + model.orfs.length > HEAVY_ITEMS;
  const { width, height } = useLayoutSize(containerSize, heavy);
  const geom = useMemo(
    () => computeGeometry(model, { width, height, rotation, measure }),
    [model, width, height, rotation, measure],
  );

  // Labels of selected / highlighted features win when space runs out.
  const selStart = sel?.range.start ?? -1;
  const selEnd = sel?.range.end ?? -1;
  const pinnedKey = useMemo(() => {
    const ids: string[] = [];
    if (highlightedFeatureId) ids.push(highlightedFeatureId);
    if (selectedFeatureIds) {
      for (const id of selectedFeatureIds) if (!ids.includes(id)) ids.push(id);
    }
    if (selEnd > selStart && model.length > 0) {
      const r = normalizeRange({ start: selStart, end: selEnd }, model.length, model.topology);
      for (const f of model.features) {
        if (f.extent.start === r.start && f.extent.end === r.end) ids.push(f.feature.id);
      }
    }
    return ids.sort().join('\u0000');
  }, [model, selStart, selEnd, highlightedFeatureId, selectedFeatureIds]);

  const placement = useMemo(() => {
    if (!geom) return null;
    const base = geom.basePlacement;
    if (!pinnedKey) return base;
    const pinned = new Set(pinnedKey.split('\u0000'));
    // Re-layout only when a pinned label is missing, so labels do not move needlessly.
    const missing = geom.candidates.some(
      (c) => c.featureId !== undefined && pinned.has(c.featureId) && !base.byKey.has(c.key),
    );
    return missing ? placeLabels(geom, pinned) : base;
  }, [geom, pinnedKey]);

  // ---- Hover ---------------------------------------------------------------------
  const [hover, setHover] = useState<HitResult | null>(null);
  const hoverKeyRef = useRef('');
  const pointerRef = useRef<{ x: number; y: number } | null>(null);
  const onFeatureHoverRef = useRef(onFeatureHover);
  onFeatureHoverRef.current = onFeatureHover;

  const updateHover = (next: HitResult | null) => {
    const key = hitKey(next);
    if (key === hoverKeyRef.current) return;
    const prevFeature = hoverKeyRef.current.startsWith('f:') ? hoverKeyRef.current.slice(2) : null;
    const nextFeature = next?.kind === 'feature' ? next.shape.id : null;
    hoverKeyRef.current = key;
    setHover(next);
    if (prevFeature !== nextFeature) onFeatureHoverRef.current?.(nextFeature);
  };

  // Geometry changed under the pointer (resize, new record): drop a stale hover.
  useEffect(() => {
    if (hoverKeyRef.current) updateHover(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [geom]);

  /** Tooltip next to the pointer (container coordinates), flipped to stay inside the map. */
  const positionTooltip = () => {
    const el = tooltipRef.current;
    const p = pointerRef.current;
    if (!el || !p) return;
    const w = el.offsetWidth;
    const h = el.offsetHeight;
    let x = p.x + 14;
    let y = p.y + 18;
    if (x + w > containerSize.width - 6) x = Math.max(6, p.x - 14 - w);
    if (y + h > containerSize.height - 6) y = Math.max(6, p.y - 12 - h);
    el.style.transform = `translate(${Math.round(x)}px, ${Math.round(y)}px)`;
  };
  useLayoutEffect(positionTooltip);

  // ---- Selection plumbing ------------------------------------------------------------
  const emit = (next: SequenceSelection | null) => {
    selRef.current = next;
    if (selection === undefined) setOwnSelection(next);
    onSelectionChange?.(next);
  };
  /** Emit only real changes (pointer moves within one base report nothing). */
  const emitChange = (next: SequenceSelection | null) => {
    if (!sameSelection(next, selRef.current)) emit(next);
  };

  const pressRef = useRef<Press | null>(null);
  const suppressClickRef = useRef(false);

  // ---- Inline centre plasmid rename -------------------------------------------------
  const [editingName, setEditingName] = useState(false);
  const [draftName, setDraftName] = useState('');
  const [savingName, setSavingName] = useState(false);
  const renameInputRef = useRef<HTMLInputElement>(null);
  const renameFormRef = useRef<HTMLDivElement>(null);
  const cancellingRenameRef = useRef(false);

  useEffect(() => {
    setEditingName(false);
    setSavingName(false);
  }, [record.id]);

  useEffect(() => {
    if (!editingName) return;
    const input = renameInputRef.current;
    if (!input) return;
    input.focus();
    input.select();
  }, [editingName]);

  const activeValidator = validateName ?? validatePlasmidName;
  const nameValidation = useMemo(
    () => (editingName ? activeValidator(draftName) : { valid: true }),
    [editingName, activeValidator, draftName],
  );
  const sanitizedSuggestion = useMemo(() => {
    if (!editingName || nameValidation.valid) return null;
    const fixed = sanitizePlasmidName(draftName);
    if (!fixed || fixed === draftName) return null;
    return activeValidator(fixed).valid ? fixed : null;
  }, [editingName, nameValidation.valid, draftName, activeValidator]);

  const beginRename = () => {
    if (!onRename) return;
    cancellingRenameRef.current = false;
    setDraftName(record.name);
    setEditingName(true);
    updateHover(null);
  };

  const cancelRename = () => {
    cancellingRenameRef.current = true;
    setEditingName(false);
    setSavingName(false);
  };

  const commitRename = async () => {
    if (!onRename || savingName) return;
    const check = activeValidator(draftName);
    if (draftName === record.name && check.valid) {
      setEditingName(false);
      return;
    }
    if (!check.valid) return;
    setSavingName(true);
    try {
      const ok = await onRename(draftName);
      if (ok !== false) setEditingName(false);
    } finally {
      setSavingName(false);
    }
  };

  /**
   * Pointer position in layout (viewBox) coordinates. Equal to the position in the element
   * except while a heavy map is scaled during a live resize (see useLayoutSize).
   */
  const localPoint = (e: { clientX: number; clientY: number }) => {
    const rect = svgRef.current?.getBoundingClientRect();
    const x = e.clientX - (rect?.left ?? 0);
    const y = e.clientY - (rect?.top ?? 0);
    if (!rect || !geom || rect.width <= 0 || rect.height <= 0) return { x, y };
    const s = Math.min(rect.width / geom.width, rect.height / geom.height);
    if (!(s > 0) || Math.abs(s - 1) < 1e-6) return { x, y };
    return { x: (x - (rect.width - geom.width * s) / 2) / s, y: (y - (rect.height - geom.height * s) / 2) / s };
  };

  /** Pointer position in the container (for the tooltip, which is not scaled). */
  const containerPoint = (e: { clientX: number; clientY: number }) => {
    const rect = containerRef.current?.getBoundingClientRect();
    return { x: e.clientX - (rect?.left ?? 0), y: e.clientY - (rect?.top ?? 0) };
  };

  const dragSelection = (d: Press, g: MapGeometry): SequenceSelection => {
    const L = g.model.length;
    if (g.model.topology === 'linear') return selectBetween(d.anchor, d.head, L, 'linear');
    return selectionFromOffset(d.anchor, d.offset, L);
  };

  const onPointerDown = (e: ReactPointerEvent<SVGSVGElement>) => {
    if (e.button !== 0 || !geom) return;
    suppressClickRef.current = false;
    const p = localPoint(e);
    const L = geom.model.length;
    const topology = geom.model.topology;
    const { r, angle } = cartesianToPolar(geom.cx, geom.cy, p.x, p.y);
    const hit = hitTest(geom, placement, p.x, p.y);
    const onLabel = 'via' in hit && hit.via === 'label';
    const draggable = L > 0 && !onLabel && r >= geom.dragInner && r <= geom.dragOuter;
    const gap = angleToGap(geom.scale, angle);
    const current = selRef.current;
    let anchor = gap;
    let offset = 0;
    if (e.shiftKey && current) {
      anchor = selectionAnchor(current, L, topology);
      offset = topology === 'circular' ? extendOffset(current, anchor, gap, L) : gap - anchor;
    }
    pressRef.current = {
      pointerId: e.pointerId,
      startX: p.x,
      startY: p.y,
      draggable,
      dragging: false,
      anchor,
      offset,
      head: gap,
      lastAngle: angle,
    };
    if (draggable) {
      try {
        svgRef.current?.setPointerCapture?.(e.pointerId);
      } catch {
        // capture is best effort (unsupported in some test environments)
      }
    }
  };

  const onPointerMove = (e: ReactPointerEvent<SVGSVGElement>) => {
    if (!geom) return;
    const p = localPoint(e);
    pointerRef.current = containerPoint(e);
    const d = pressRef.current;
    if (d && d.pointerId === e.pointerId) {
      if (!d.draggable) return;
      if (!d.dragging) {
        if (Math.hypot(p.x - d.startX, p.y - d.startY) < DRAG_THRESHOLD) return;
        d.dragging = true;
        updateHover(null);
      }
      const L = geom.model.length;
      const { angle } = cartesianToPolar(geom.cx, geom.cy, p.x, p.y);
      const gap = angleToGap(geom.scale, angle);
      if (geom.model.topology === 'circular') {
        // Track the cumulative angle so drags can cross the origin in either direction (and
        // keep extending past it); the gap under the pointer fixes rounding drift.
        const cumulative = d.offset + angleDelta(d.lastAngle, angle) / degreesPerBase(geom.scale);
        let off = gap - d.anchor;
        off += Math.round((cumulative - off) / L) * L;
        d.offset = Math.max(-L, Math.min(L, off));
      } else {
        // Linear: follow the pointer, but never jump across the gap at the origin.
        d.head = Math.abs(gap - d.head) > L / 2 ? (d.head < L / 2 ? 0 : L) : gap;
      }
      d.lastAngle = angle;
      emitChange(dragSelection(d, geom));
      return;
    }
    const hit = hitTest(geom, placement, p.x, p.y);
    const interactive = hit.kind === 'ring' || hit.kind === 'background' ? null : hit;
    updateHover(interactive);
    const svg = svgRef.current;
    if (svg) svg.style.cursor = interactive ? 'pointer' : '';
    positionTooltip();
  };

  const endPress = (e: ReactPointerEvent<SVGSVGElement>) => {
    const d = pressRef.current;
    if (!d || d.pointerId !== e.pointerId) return;
    pressRef.current = null;
    try {
      svgRef.current?.releasePointerCapture?.(e.pointerId);
    } catch {
      // already released
    }
    if (d.dragging) {
      // The click that follows a drag must not also act on what is under the pointer.
      suppressClickRef.current = true;
      if (geom) emitChange(dragSelection(d, geom));
    }
  };

  const onPointerCancel = (e: ReactPointerEvent<SVGSVGElement>) => {
    const d = pressRef.current;
    if (!d || d.pointerId !== e.pointerId) return;
    pressRef.current = null;
    if (d.dragging) suppressClickRef.current = true;
  };

  const onClick = (e: ReactMouseEvent<SVGSVGElement>) => {
    if (suppressClickRef.current) {
      suppressClickRef.current = false;
      return;
    }
    if (!geom) return;
    const p = localPoint(e);
    const hit = hitTest(geom, placement, p.x, p.y);
    const L = geom.model.length;
    const topology = geom.model.topology;
    const current = selRef.current;
    const selectOrExtend = (range: Range) =>
      emit(
        selectRange(
          e.shiftKey && current && hasSelectedBases(current) ? coverRanges(current.range, range, L, topology) : range,
          L,
          topology,
        ),
      );
    switch (hit.kind) {
      case 'feature':
        selectOrExtend(hit.shape.item.extent);
        onFeatureClick?.(hit.shape.id, {
          clickCount: Math.max(1, e.detail || 1),
          shiftKey: e.shiftKey,
          metaKey: e.metaKey,
          ctrlKey: e.ctrlKey,
        });
        break;
      case 'enzyme':
        onEnzymeClick?.(hit.shape.item.site);
        break;
      case 'primer':
        selectOrExtend(hit.shape.item.site.range);
        onPrimerClick?.(hit.shape.item.site.primerId, {
          clickCount: Math.max(1, e.detail || 1),
          shiftKey: e.shiftKey,
          metaKey: e.metaKey,
          ctrlKey: e.ctrlKey,
        });
        break;
      case 'orf':
        selectOrExtend(hit.shape.item.orf.range);
        break;
      case 'ring': {
        if (L <= 0) break;
        const gap = angleToGap(geom.scale, cartesianToPolar(geom.cx, geom.cy, p.x, p.y).angle);
        emit(e.shiftKey && current ? extendToGap(current, gap, L, topology) : caretAt(gap));
        break;
      }
      case 'background':
        if (current) emit(null);
        break;
    }
  };

  const onContextMenuEvent = (e: ReactMouseEvent<SVGSVGElement>) => {
    if (!onContextMenu || !geom) return;
    e.preventDefault();
    const p = localPoint(e);
    onContextMenu(hitToTarget(hitTest(geom, placement, p.x, p.y), geom), e);
  };

  const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (editingName) return;
    if (e.key === 'Escape' && selRef.current) {
      e.stopPropagation();
      emit(null);
    }
  };

  const L = model.length;
  const scaled = !!geom && (geom.width !== containerSize.width || geom.height !== containerSize.height);
  const centreOverlay = useMemo(() => {
    if (!geom || !onRename) return null;
    const hasContainer = containerSize.width > 0 && containerSize.height > 0;
    const s =
      scaled && hasContainer
        ? Math.min(containerSize.width / geom.width, containerSize.height / geom.height)
        : 1;
    const ox = scaled && hasContainer ? (containerSize.width - geom.width * s) / 2 : 0;
    const oy = scaled && hasContainer ? (containerSize.height - geom.height * s) / 2 : 0;
    const x = ox + geom.cx * s;
    const y = oy + (geom.centre.nameY - geom.centre.nameSize * 0.34) * s;
    const nameW = Math.max(56, geom.centre.nameWidth * s + 34);
    const nameH = Math.max(22, geom.centre.nameSize * s * 1.45);
    const editorW = Math.max(184, Math.min(280, Math.round(geom.centreRadius * s * 1.75)));
    const fontSize = Math.max(11, Math.min(18, geom.centre.nameSize * s));
    return { x, y, nameW, nameH, editorW, fontSize };
  }, [geom, onRename, scaled, containerSize.width, containerSize.height]);
  const nFeatures = record.features.length;
  const ariaLabel = `Plasmid map of ${record.name || 'Untitled'}, ${formatBp(L)}${
    record.topology === 'linear' ? ', linear' : ''
  }, ${formatInt(nFeatures)} feature${nFeatures === 1 ? '' : 's'}`;
  const hoverFeatureId = hover?.kind === 'feature' ? hover.shape.id : null;
  const hoverProps: HoverProps | null = geom
    ? {
        geom,
        placement,
        hover,
        highlightedFeatureId: highlightedFeatureId !== hoverFeatureId ? highlightedFeatureId : null,
        selectedFeatureIds,
      }
    : null;
  const selectionText = !sel
    ? ''
    : sel.range.end > sel.range.start
      ? `Selected ${formatRangeText(sel.range, L)}, ${formatBp(Math.min(L, sel.range.end - sel.range.start))}`
      : sel.caret <= 0 || (record.topology === 'circular' && sel.caret >= L)
        ? `Caret at the ${record.topology === 'circular' ? 'origin' : 'start'}`
        : `Caret after base ${formatInt(sel.caret)}`;

  return (
    <div
      ref={containerRef}
      className={cn(styles.root, className)}
      tabIndex={0}
      role="group"
      aria-roledescription="plasmid map"
      aria-label={ariaLabel}
      onKeyDown={onKeyDown}
      // The focus ring is for keyboard focus only: shift+click and Escape are part of mouse use.
      onPointerDown={(e) => e.currentTarget.setAttribute('data-pointer-focus', '')}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) e.currentTarget.removeAttribute('data-pointer-focus');
      }}
    >
      {geom && (
        <svg
          ref={svgRef}
          className={styles.svg}
          // Drawn at its layout size (1:1, crisp). A heavy map that is waiting for a live resize
          // to settle is scaled to the container meanwhile (see useLayoutSize).
          width={scaled ? '100%' : geom.width}
          height={scaled ? '100%' : geom.height}
          viewBox={`0 0 ${geom.width} ${geom.height}`}
          preserveAspectRatio="xMidYMid meet"
          aria-hidden="true"
          data-testid="circular-map-svg"
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={endPress}
          onPointerCancel={onPointerCancel}
          onPointerLeave={() => {
            pointerRef.current = null;
            if (!pressRef.current) updateHover(null);
          }}
          onClick={onClick}
          onContextMenu={onContextMenuEvent}
        >
          <SelectionUnderlay geom={geom} selection={sel} idPrefix={idPrefix} />
          <LeaderLayer placement={placement} />
          {hoverProps && <HoverLabelLayer {...hoverProps} />}
          <ShapeLayer geom={geom} idPrefix={idPrefix} hideCentreName={editingName} />
          {showAlignments && record.alignedSequences && record.alignedSequences.length > 0 && (
            <AlignedArcLayer geom={geom} alignedSequences={record.alignedSequences} />
          )}
          <LabelLayer geom={geom} placement={placement} />
          <SelectionOverlay geom={geom} selection={sel} />
          {hoverProps && <HoverShapeLayer {...hoverProps} />}
        </svg>
      )}
      {geom && centreOverlay && !editingName && (
        <button
          type="button"
          className={styles.centreRenameBtn}
          style={{
            left: centreOverlay.x,
            top: centreOverlay.y,
            width: centreOverlay.nameW,
            height: centreOverlay.nameH,
          }}
          title="Click to rename plasmid"
          aria-label={`Rename plasmid ${record.name || 'Untitled'}`}
          data-testid="circular-centre-rename-btn"
          onPointerDown={(e) => e.stopPropagation()}
          onClick={(e) => {
            e.stopPropagation();
            beginRename();
          }}
        >
          <span className={styles.centreRenameGlyph} aria-hidden="true">
            <svg width="11" height="11" viewBox="0 0 16 16" fill="none">
              <path
                d="M11.6 2.1a1.5 1.5 0 0 1 2.12 2.12l-7.8 7.8-3.02.9.9-3.02 7.8-7.8Z"
                stroke="currentColor"
                strokeWidth="1.4"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          </span>
        </button>
      )}
      {geom && centreOverlay && editingName && (
        <div
          ref={renameFormRef}
          className={styles.centreRenameForm}
          style={{
            left: centreOverlay.x,
            top: centreOverlay.y,
            width: centreOverlay.editorW,
          }}
          data-testid="circular-centre-rename-form"
          onPointerDown={(e) => e.stopPropagation()}
          onClick={(e) => e.stopPropagation()}
          onDoubleClick={(e) => e.stopPropagation()}
          onBlur={(e) => {
            if (cancellingRenameRef.current || savingName) return;
            if (renameFormRef.current?.contains(e.relatedTarget as Node | null)) return;
            if (draftName !== record.name && nameValidation.valid) {
              void commitRename();
            } else {
              setEditingName(false);
            }
          }}
        >
          <div className={styles.centreRenameRow}>
            <input
              ref={renameInputRef}
              type="text"
              className={cn(styles.centreRenameInput, !nameValidation.valid && styles.centreRenameInputInvalid)}
              style={{ fontSize: centreOverlay.fontSize }}
              value={draftName}
              maxLength={MAX_PLASMID_NAME_LENGTH + 16}
              disabled={savingName}
              spellCheck={false}
              autoComplete="off"
              aria-label="Plasmid name"
              aria-invalid={!nameValidation.valid}
              onChange={(e) => setDraftName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  e.stopPropagation();
                  void commitRename();
                } else if (e.key === 'Escape') {
                  e.preventDefault();
                  e.stopPropagation();
                  cancelRename();
                }
              }}
            />
            <button
              type="button"
              className={cn(styles.centreRenameAction, styles.centreRenameActionConfirm)}
              title="Rename plasmid & file (Enter)"
              aria-label="Confirm rename"
              disabled={!nameValidation.valid || savingName}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => void commitRename()}
            >
              ✓
            </button>
            <button
              type="button"
              className={styles.centreRenameAction}
              title="Cancel (Esc)"
              aria-label="Cancel rename"
              disabled={savingName}
              onMouseDown={(e) => e.preventDefault()}
              onClick={cancelRename}
            >
              ✕
            </button>
          </div>
          {!nameValidation.valid ? (
            <div className={styles.centreRenameError} role="alert">
              <span>{nameValidation.message}</span>
              {sanitizedSuggestion && (
                <button
                  type="button"
                  className={styles.centreRenameFixBtn}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => {
                    setDraftName(sanitizedSuggestion);
                    renameInputRef.current?.focus();
                  }}
                >
                  Use {sanitizedSuggestion}
                </button>
              )}
            </div>
          ) : (
            <div className={styles.centreRenameHint}>A–Z, 0–9, - and _ only · syncs file name</div>
          )}
        </div>
      )}
      {geom && hover && (
        <div ref={tooltipRef} className={styles.tooltip} role="tooltip">
          <TooltipContent hit={hover} geom={geom} />
        </div>
      )}
      <div className={styles.srOnly} aria-live="polite">
        {selectionText}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Layers
// ---------------------------------------------------------------------------

function selectionAngles(geom: MapGeometry, sel: SequenceSelection) {
  const r = normalizeRange(sel.range, geom.model.length, geom.model.topology);
  return { a0: positionToAngle(geom.scale, r.start), a1: positionToAngle(geom.scale, r.end) };
}

function SelectionUnderlay({
  geom,
  selection,
  idPrefix,
}: {
  geom: MapGeometry;
  selection: SequenceSelection | null;
  idPrefix: string;
}) {
  if (!hasSelectedBases(selection) || geom.model.length <= 0) return null;
  const { a0, a1 } = selectionAngles(geom, selection);
  const id = `${idPrefix}selfill`;
  // The wedge fades towards the centre: emphasis stays on the selected arc and the
  // record name in the middle remains legible.
  return (
    <g pointerEvents="none">
      <defs>
        <radialGradient id={id} gradientUnits="userSpaceOnUse" cx={geom.cx} cy={geom.cy} r={geom.radius}>
          <stop offset="0" className={styles.selStopCentre} />
          <stop offset="0.55" className={styles.selStopMid} />
          <stop offset="1" className={styles.selStopEdge} />
        </radialGradient>
      </defs>
      <path
        className={styles.selWedge}
        style={{ fill: `url(#${id})` }}
        d={wedgePath(geom.cx, geom.cy, geom.radius, a0, a1)}
        data-testid="circular-selection"
      />
    </g>
  );
}

function SelectionOverlay({ geom, selection }: { geom: MapGeometry; selection: SequenceSelection | null }) {
  if (!selection || geom.model.length <= 0) return null;
  const { cx, cy, radius: R } = geom;
  if (selection.range.end > selection.range.start) {
    const { a0, a1 } = selectionAngles(geom, selection);
    const full = a1 - a0 >= 359.999;
    return (
      <g pointerEvents="none">
        {!full && (
          <path
            className={styles.selEdge}
            d={`${radialLinePath(cx, cy, geom.centreRadius, R, a0)} ${radialLinePath(cx, cy, geom.centreRadius, R, a1)}`}
          />
        )}
        <path className={styles.selArc} d={arcPath(cx, cy, R, a0, a1)} data-testid="circular-selection-arc" />
      </g>
    );
  }
  const angle = positionToAngle(geom.scale, selection.range.start);
  const outer = geom.ringOuter + 4;
  const knob = polarToCartesian(cx, cy, outer + 2.5, angle);
  const inner = Math.max(geom.centreRadius, 8);
  return (
    <g pointerEvents="none" data-testid="circular-caret">
      <path className={styles.caret} d={radialLinePath(cx, cy, inner, outer, angle)} />
      <circle className={styles.caretKnob} cx={knob.x} cy={knob.y} r={2.75} />
    </g>
  );
}

const LeaderLayer = memo(function LeaderLayer({ placement }: { placement: LabelPlacement | null }) {
  if (!placement || placement.labels.length === 0) return null;
  const regular: string[] = [];
  const primer: string[] = [];
  for (const l of placement.labels) {
    if (l.candidate.ref.kind === 'primer') primer.push(l.leader);
    else regular.push(l.leader);
  }
  return (
    <g pointerEvents="none">
      {regular.length > 0 && <path className={styles.leader} d={regular.join(' ')} />}
      {primer.length > 0 && <path className={styles.leaderPrimer} d={primer.join(' ')} />}
    </g>
  );
});

const AlignedArcLayer = memo(function AlignedArcLayer({
  geom,
  alignedSequences,
}: {
  geom: MapGeometry;
  alignedSequences: NonNullable<SeqRecord['alignedSequences']>;
}) {
  const L = geom.model.length;
  if (L <= 0) return null;
  const visible = alignedSequences.filter((a) => a.aligned && a.visible);
  if (visible.length === 0) return null;
  const { cx, cy, scale } = geom;
  const baseR = Math.max(geom.centreRadius + 10, geom.radius - 12);
  return (
    <g data-testid="circular-alignments" pointerEvents="none">
      {visible.map((aln, idx) => {
        const norm = normalizeRange(aln.refRange, L, geom.model.topology);
        if (norm.end <= norm.start) return null;
        const r = Math.max(geom.centreRadius + 6, baseR - (idx % 4) * 6);
        const a0 = positionToAngle(scale, norm.start);
        const a1 = positionToAngle(scale, norm.end);
        const arcD = arcPath(cx, cy, r, a0, a1);
        const tipAngle = aln.strand === 1 ? a1 : a0;
        const tipPt = polarToCartesian(cx, cy, r, tipAngle);
        const backAngle = aln.strand === 1 ? tipAngle - 2.2 : tipAngle + 2.2;
        const p1 = polarToCartesian(cx, cy, r - 3.2, backAngle);
        const p2 = polarToCartesian(cx, cy, r + 3.2, backAngle);
        const headD = `M${tipPt.x} ${tipPt.y}L${p1.x} ${p1.y}L${p2.x} ${p2.y}Z`;
        return (
          <g key={aln.id} data-alignment-id={aln.id}>
            <path d={arcD} fill="none" stroke="#991b1b" strokeWidth={2.5} strokeLinecap="round" />
            <path d={headD} fill="#991b1b" />
          </g>
        );
      })}
    </g>
  );
});

const ShapeLayer = memo(function ShapeLayer({
  geom,
  idPrefix,
  hideCentreName = false,
}: {
  geom: MapGeometry;
  idPrefix: string;
  hideCentreName?: boolean;
}) {
  const { cx, ruler, centre } = geom;
  const empty = geom.model.length <= 0;
  const withCurved = geom.features.filter((f) => f.inside || f.below);
  return (
    <g>
      {withCurved.length > 0 && (
        <defs>
          {withCurved.map((f) => {
            const cur = (f.inside ?? f.below)!;
            return <path key={cur.key} id={`${idPrefix}${cur.key}`} d={cur.d} />;
          })}
        </defs>
      )}
      {ruler && (
        <g>
          {ruler.circle && <path className={styles.rulerCircle} d={ruler.circle} />}
          {ruler.minor && <path className={styles.tickMinor} d={ruler.minor} />}
          {ruler.major && <path className={styles.tickMajor} d={ruler.major} />}
          <path className={styles.tickOrigin} d={ruler.origin} />
          {ruler.labels.map((t) => (
            <text
              key={t.text}
              className={styles.tickLabel}
              x={t.x}
              y={t.y}
              transform={t.transform}
              style={{ fontSize: ruler.fontSize }}
            >
              {t.text}
            </text>
          ))}
        </g>
      )}
      <path className={empty ? styles.backboneEmpty : styles.backbone} d={geom.backbone} />
      {geom.backboneEnds && <path className={styles.backboneEnds} d={geom.backboneEnds} />}
      {geom.orfs.length > 0 && (
        <g>
          {geom.orfs.map((o) => (
            <path key={o.index} className={o.item.orf.strand === 1 ? styles.orfFwd : styles.orfRev} d={o.d} />
          ))}
        </g>
      )}
      <g>
        {geom.featureOrder.map((i) => {
          const f = geom.features[i];
          return (
            <g key={f.id} data-feature-id={f.id}>
              {f.connectors && <path className={styles.connector} d={f.connectors} style={{ stroke: f.stroke }} />}
              <path className={styles.feature} d={f.d} style={{ fill: f.fill, stroke: f.stroke }} />
              {f.inside && (
                <text
                  className={styles.insideLabel}
                  data-label-tier="inside"
                  style={{ fontSize: f.inside.fontSize, fill: labelColorOnFill(f.fill) }}
                >
                  <textPath href={`#${idPrefix}${f.inside.key}`} startOffset="50%">
                    {f.inside.text}
                  </textPath>
                </text>
              )}
              {f.below && (
                <>
                  {f.below.leader && <path className={styles.belowLeader} d={f.below.leader} />}
                  <text className={styles.belowLabel} data-label-tier="below" style={{ fontSize: f.below.fontSize }}>
                    <textPath href={`#${idPrefix}${f.below.key}`} startOffset="50%">
                      {f.below.text}
                    </textPath>
                  </text>
                </>
              )}
            </g>
          );
        })}
      </g>
      {geom.primers.length > 0 && (
        <g>
          {geom.primers.map((p) => (
            <path key={p.index} className={p.item.site.strand === 1 ? styles.primerFwd : styles.primerRev} d={p.d} />
          ))}
        </g>
      )}
      {geom.enzymes.length > 0 && (
        <g>
          {geom.enzymes.map((e) => (
            <path key={e.index} className={cn(styles.enzymeTick, e.item.unique && styles.enzymeTickUnique)} d={e.d} />
          ))}
        </g>
      )}
      <g pointerEvents="none">
        {!hideCentreName && centre.name && (
          <text className={styles.centreName} x={cx} y={centre.nameY} style={{ fontSize: centre.nameSize }}>
            {centre.name}
          </text>
        )}
        <text className={styles.centreDetail} x={cx} y={centre.detailY} style={{ fontSize: centre.detailSize }}>
          {centre.detail}
        </text>
        {centre.note && (
          <text className={styles.centreNote} x={cx} y={centre.noteY} style={{ fontSize: centre.detailSize }}>
            {centre.note}
          </text>
        )}
      </g>
    </g>
  );
});

const TONE_CLASS: Record<LabelTone, string> = {
  feature: styles.label,
  enzyme: styles.labelEnzyme,
  enzymeUnique: styles.labelEnzymeUnique,
  primerFwd: styles.labelPrimerFwd,
  primerRev: styles.labelPrimerRev,
};

const LabelLayer = memo(function LabelLayer({
  geom,
  placement,
}: {
  geom: MapGeometry;
  placement: LabelPlacement | null;
}) {
  if (!placement) return null;
  // Outside feature labels sit in a box tinted like the feature, SnapGene-style; the box adds `pad` on each side of the text.
  const pad = geom.labelFrame.chipWidth / 2;
  const boxH = Math.max(8, geom.labelLineHeight - 2);
  return (
    <g style={{ fontSize: geom.labelFontSize }}>
      {placement.labels.map((l) => {
        const c = l.candidate;
        const textX = c.chip ? l.x + l.side * pad : l.x;
        return (
          <g key={c.key}>
            {c.chip && (
              <rect
                className={styles.labelBox}
                x={l.side === 1 ? l.x : l.x - l.width}
                y={l.y - boxH / 2}
                width={l.width}
                height={boxH}
                rx={3}
                style={{
                  fill: `color-mix(in srgb, ${c.chip} 38%, white)`,
                  stroke: `color-mix(in srgb, ${c.chip} 70%, #555)`,
                }}
              />
            )}
            <text
              className={TONE_CLASS[c.tone]}
              x={textX}
              y={l.baseline}
              textAnchor={l.side === 1 ? 'start' : 'end'}
              style={{ fontWeight: c.fontWeight }}
              data-label-key={c.key}
              data-label-tier={c.ref.kind === 'feature' ? 'outside' : undefined}
            >
              {l.text}
            </text>
          </g>
        );
      })}
      {placement.notes.map((n) => (
        <text key={`${n.anchor}${n.x}`} className={styles.note} x={n.x} y={n.y} textAnchor={n.anchor} data-testid="circular-more">
          {n.text}
        </text>
      ))}
    </g>
  );
});

/** Every site of the hovered enzyme: hovering one cut shows where else the enzyme cuts. */
function sitesOfSameEnzyme(geom: MapGeometry, hover: HitResult | null) {
  if (hover?.kind !== 'enzyme') return [];
  const name = hover.shape.item.site.enzyme;
  return geom.enzymes.filter((e) => e.item.site.enzyme === name);
}

/** Keys of the outside labels and feature ids to emphasise for the hover / highlight state. */
function emphasis(
  geom: MapGeometry,
  hover: HitResult | null,
  highlightedFeatureId: string | null,
  selectedFeatureIds?: readonly string[],
) {
  const labelKeys: string[] = [];
  const featureIds: Array<[string, 'hover' | 'highlight']> = [];
  const added = new Set<string>();
  const addHighlight = (id: string) => {
    if (!id || added.has(id)) return;
    added.add(id);
    featureIds.push([id, 'highlight']);
    labelKeys.push(`f:${id}`);
  };
  if (highlightedFeatureId) addHighlight(highlightedFeatureId);
  if (selectedFeatureIds) {
    for (const id of selectedFeatureIds) addHighlight(id);
  }
  if (hover?.kind === 'feature') {
    featureIds.push([hover.shape.id, 'hover']);
    labelKeys.push(`f:${hover.shape.id}`);
  } else if (hover?.kind === 'enzyme') {
    for (const e of sitesOfSameEnzyme(geom, hover)) labelKeys.push(`e:${e.index}`);
  } else if (hover?.kind === 'primer') labelKeys.push(`p:${hover.shape.index}`);
  return { labelKeys, featureIds };
}

interface HoverProps {
  geom: MapGeometry;
  placement: LabelPlacement | null;
  hover: HitResult | null;
  highlightedFeatureId: string | null;
  selectedFeatureIds?: readonly string[];
}

/** Under the labels: a soft pill behind each emphasised label and its leader drawn darker. */
function HoverLabelLayer({ geom, placement, hover, highlightedFeatureId, selectedFeatureIds }: HoverProps) {
  const hasSelected = Boolean(selectedFeatureIds && selectedFeatureIds.length > 0);
  if (!placement || (!hover && !highlightedFeatureId && !hasSelected)) return null;
  const parts: ReactNode[] = [];
  for (const key of emphasis(geom, hover, highlightedFeatureId, selectedFeatureIds).labelKeys) {
    const l = placement.byKey.get(key);
    if (!l) continue;
    const b = l.box;
    parts.push(<path key={`lead-${key}`} className={styles.hoverLeader} d={l.leader} />);
    parts.push(
      <rect
        key={`pill-${key}`}
        className={styles.hoverLabel}
        x={b.x0 - 4}
        y={b.y0 + 0.5}
        width={b.x1 - b.x0 + 8}
        height={b.y1 - b.y0 - 1}
        rx={4}
      />,
    );
  }
  return parts.length ? <g pointerEvents="none">{parts}</g> : null;
}

/** Over the shapes: outline of the hovered / highlighted annotation. */
function HoverShapeLayer({ geom, hover, highlightedFeatureId, selectedFeatureIds }: HoverProps) {
  const hasSelected = Boolean(selectedFeatureIds && selectedFeatureIds.length > 0);
  if (!hover && !highlightedFeatureId && !hasSelected) return null;
  const parts: ReactNode[] = [];
  for (const [id, kind] of emphasis(geom, hover, highlightedFeatureId, selectedFeatureIds).featureIds) {
    const f = geom.features.find((s) => s.id === id);
    if (f) {
      parts.push(
        <path key={`f-${id}`} className={kind === 'hover' ? styles.hoverFeature : styles.highlightFeature} d={f.d} />,
      );
    }
  }
  for (const e of sitesOfSameEnzyme(geom, hover)) {
    parts.push(<path key={`tick-${e.index}`} className={styles.hoverTick} d={e.d} />);
  }
  if (hover?.kind === 'primer' || hover?.kind === 'orf') {
    parts.push(<path key="shape" className={styles.hoverShape} d={hover.shape.d} />);
  }
  return parts.length ? <g pointerEvents="none">{parts}</g> : null;
}

// ---------------------------------------------------------------------------
// Tooltip
// ---------------------------------------------------------------------------

function TooltipContent({ hit, geom }: { hit: HitResult; geom: MapGeometry }) {
  const L = geom.model.length;
  switch (hit.kind) {
    case 'feature': {
      const f = hit.shape.item.feature;
      // Pieces, not raw segments: a join split at the origin is one continuous feature.
      const parts = hit.shape.item.pieces.length;
      return (
        <>
          <div className={styles.ttTitle}>
            <span className={styles.ttSwatch} style={{ background: hit.shape.fill }} />
            <span className={styles.ttTitleText}>{f.name || f.type}</span>
          </div>
          <div className={styles.ttMeta}>
            {f.type} · {strandText(f.strand)}
            {parts > 1 ? ` · ${parts} segments` : ''}
          </div>
          <div className={styles.ttRange}>
            {formatRangeText(hit.shape.item.extent, L)} · {formatBp(featureLength(f))}
          </div>
        </>
      );
    }
    case 'enzyme': {
      const { site, unique, cutCount, label } = hit.shape.item;
      const at = label.slice(label.lastIndexOf('(') + 1, -1);
      return (
        <>
          <div className={styles.ttTitle}>
            <span className={styles.ttTitleText}>{site.enzyme}</span>
          </div>
          <div className={styles.ttMeta}>
            {unique ? 'Unique cutter' : cutCount === 0 ? 'Does not cut' : `Cuts ${formatInt(cutCount)} times`}
            {site.cuts.length ? ` · cuts after ${at}` : ''}
          </div>
          <div className={styles.ttRange}>
            Site {formatRangeText(normalizeRange(site.range, L, geom.model.topology), L)} ·{' '}
            {site.strand === 1 ? 'top strand' : 'bottom strand'}
          </div>
        </>
      );
    }
    case 'primer': {
      const s = hit.shape.item.site;
      return (
        <>
          <div className={styles.ttTitle}>
            <span className={styles.ttTitleText}>{hit.shape.item.name}</span>
          </div>
          <div className={styles.ttMeta}>
            {s.strand === 1 ? 'Forward primer' : 'Reverse primer'}
            {s.tm !== undefined ? ` · Tm ${s.tm.toFixed(1)} °C` : ''}
            {s.mismatches > 0 ? ` · ${s.mismatches} mismatch${s.mismatches === 1 ? '' : 'es'}` : ''}
          </div>
          <div className={styles.ttRange}>
            {formatRangeText(normalizeRange(s.range, L, geom.model.topology), L)} · {formatBp(s.annealedLength)}
            {s.tailLength > 0 ? ` + ${formatInt(s.tailLength)} nt tail` : ''}
          </div>
        </>
      );
    }
    case 'orf': {
      const o = hit.shape.item.orf;
      return (
        <>
          <div className={styles.ttTitle}>
            <span className={styles.ttTitleText}>ORF · {formatInt(o.aaLength)} aa</span>
          </div>
          <div className={styles.ttMeta}>
            Frame {o.strand === 1 ? '+' : '−'}
            {o.frame + 1} · {strandText(o.strand)}
            {o.hasStop ? '' : ' · no stop codon'}
          </div>
          <div className={styles.ttRange}>
            {formatRangeText(normalizeRange(o.range, L, geom.model.topology), L)} ·{' '}
            {formatBp(o.range.end - o.range.start)}
          </div>
        </>
      );
    }
    default:
      return null;
  }
}
