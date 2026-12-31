import { makeRecord } from '@hhereditas/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { platform } from '../../platform';
import { useApp } from '../../state/store';
import { defaultMapFileName, exportMapImage, serializeMapSvg } from '../exportMap';

describe('Map export (.svg / .png)', () => {
  beforeEach(() => {
    useApp.setState({ documents: [], activeId: null, sheet: null, sheetOptions: {}, closePrompt: null, status: null });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    document.body.innerHTML = '';
  });

  it('produces coding-safe default map file names for png and svg', () => {
    expect(defaultMapFileName('pUC19_GFP.dna', 'png')).toBe('pUC19_GFP.png');
    expect(defaultMapFileName('pUC19_GFP.gb', 'svg')).toBe('pUC19_GFP.svg');
    expect(defaultMapFileName('my plasmid (v1.2)', 'png')).toBe('my_plasmid_v1_2.png');
  });

  it('serializes a live map SVG into a standalone document with backdrop, inlined styles, and xlink:href', () => {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 600 400');
    svg.setAttribute('data-testid', 'circular-map-svg');
    svg.setAttribute('class', 'transient-module-class');

    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('id', 'arc-1');
    path.setAttribute('d', 'M 10 10 L 100 10');
    path.setAttribute('class', 'backbone');
    path.style.stroke = 'rgb(30, 41, 59)';
    path.style.fill = 'none';
    svg.appendChild(path);

    const text = document.createElementNS('http://www.w3.org/2000/svg', 'text');
    const tp = document.createElementNS('http://www.w3.org/2000/svg', 'textPath');
    tp.setAttribute('href', '#arc-1');
    tp.textContent = 'AmpR';
    text.appendChild(tp);
    svg.appendChild(text);
    document.body.appendChild(svg);

    const out = serializeMapSvg(svg, {
      backgroundColor: '#ffffff',
      footer: { title: 'pUC19', subtitle: '2,686 bp' },
    });

    expect(out.width).toBe(600);
    expect(out.height).toBe(452);
    expect(out.svg).toContain('<?xml version="1.0" encoding="UTF-8"?>');
    expect(out.svg).toContain('xmlns="http://www.w3.org/2000/svg"');
    expect(out.svg).toContain('viewBox="0 0 600 452"');
    expect(out.svg).toContain('<rect x="0" y="0" width="600" height="452" fill="#ffffff"');
    expect(out.svg).toContain('xlink:href="#arc-1"');
    expect(out.svg).toContain('AmpR');
    expect(out.svg).toContain('pUC19');
    expect(out.svg).toContain('2,686 bp');
    expect(out.svg).not.toContain('transient-module-class');
    expect(out.svg).not.toContain('class="backbone"');
  });

  it('exports the mounted SVG map via platform.saveExportedFile and flashes status', async () => {
    const container = document.createElement('div');
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 500 500');
    svg.setAttribute('data-testid', 'circular-map-svg');
    const title = document.createElementNS('http://www.w3.org/2000/svg', 'text');
    title.textContent = 'pExportTest';
    svg.appendChild(title);
    container.appendChild(svg);
    document.body.appendChild(container);

    const saveSpy = vi.spyOn(platform, 'saveExportedFile').mockResolvedValue('pExportTest.svg');
    const rec = makeRecord({ name: 'pExportTest', seq: 'ATGCGTACGTAG', topology: 'circular' });

    const ok = await exportMapImage({
      format: 'svg',
      record: rec,
      fileName: 'pExportTest.dna',
      mapMode: 'circular',
      enzymeSites: [],
      primerSites: [],
      orfs: [],
      container,
    });

    expect(ok).toBe(true);
    expect(saveSpy).toHaveBeenCalledTimes(1);
    const call = saveSpy.mock.calls[0][0];
    expect(call.defaultName).toBe('pExportTest.svg');
    expect(call.extension).toBe('svg');
    expect(call.mimeType).toBe('image/svg+xml;charset=utf-8');
    expect(String(call.data)).toContain('pExportTest');
    expect(useApp.getState().status?.text).toContain('pExportTest.svg');
  });
});
