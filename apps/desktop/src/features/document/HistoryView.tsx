/**
 * History tab view: displays the SnapGene cloning history tree (`record.history` from packets
 * 0x07 / 0x0B) with mini plasmid/linear maps, operation details and ancestor resurrection
 * ("Open as New Document"), alongside the in-session Undo / Redo edit stack.
 */
import type { Feature, HistoryNode, HistoryNodeFile, SeqRecord } from '@hhereditas/core';
import { newId } from '@hhereditas/core';
import { Button, SegmentedControl, cx } from '@hhereditas/ui';
import { featureFill, formatInt } from '@hhereditas/viewer';
import {
  ChevronDown,
  ChevronRight,
  ExternalLink,
  GitBranch,
  History as HistoryIcon,
  Redo2,
  Undo2,
} from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { openAsNewDocument } from '../../app/commands';
import { isDirty, type DocumentState } from '../../state/documents';
import { useApp } from '../../state/store';
import styles from './HistoryView.module.css';

const OPERATION_LABELS: Readonly<Record<string, string>> = {
  invalid: 'Starting Molecule',
  insert: 'Insert Bases',
  remove: 'Delete Bases',
  replace: 'Replace Bases',
  flip: 'Flip / Reverse Complement',
  amplifyFragment: 'PCR Amplification',
  insertFragment: 'Insert Fragment',
  insertFragments: 'Insert Fragments',
  ligateFragments: 'Ligation',
  gibsonAssembly: 'Gibson Assembly',
  goldenGateAssembly: 'Golden Gate Assembly',
  inFusionCloning: 'In-Fusion Cloning',
  topoCloning: 'TOPO Cloning',
  taCloning: 'TA Cloning',
  gatewayCloning: 'Gateway Cloning',
  restrictionCloning: 'Restriction Cloning',
  mutagenesis: 'Site-Directed Mutagenesis',
  siteDirectedMutagenesis: 'Site-Directed Mutagenesis',
  makeCircular: 'Circularize',
  makeLinear: 'Linearize',
  changeOrigin: 'Set Origin',
  setOrigin: 'Set Origin',
  changeMethylation: 'Change Methylation',
  changeStrandedness: 'Change Strandedness',
  annealOligos: 'Anneal Oligos',
};

/** Human-readable label for a SnapGene `<Node operation="...">` code. */
export function formatHistoryOperation(operation: string): string {
  const known = OPERATION_LABELS[operation];
  if (known) return known;
  if (!operation) return 'Edit';
  const spaced = operation.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ');
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

/** Human-readable summary for a SnapGene `<InputSummary .../>` element (0-based → 1-based). */
export function formatInputSummary(summary: Readonly<Record<string, string>>): string {
  const manip = summary.manipulation ?? '';
  const n1 = summary.val1 !== undefined ? Number.parseInt(summary.val1, 10) : Number.NaN;
  const n2 = summary.val2 !== undefined ? Number.parseInt(summary.val2, 10) : Number.NaN;
  if (manip === 'insertAt' && Number.isFinite(n1)) {
    return `Insert at bp ${formatInt(n1 + 1)}`;
  }
  if (manip === 'remove' && Number.isFinite(n1) && Number.isFinite(n2)) {
    const len = n2 >= n1 ? n2 - n1 + 1 : 0;
    return `Delete bp ${formatInt(n1 + 1)}..${formatInt(n2 + 1)}${len > 0 ? ` (${formatInt(len)} bp)` : ''}`;
  }
  if (manip === 'replace' && Number.isFinite(n1) && Number.isFinite(n2)) {
    const len = n2 >= n1 ? n2 - n1 + 1 : 0;
    return `Replace bp ${formatInt(n1 + 1)}..${formatInt(n2 + 1)}${len > 0 ? ` (${formatInt(len)} bp)` : ''}`;
  }
  const enzymes = [summary.name1, summary.name2].filter(Boolean);
  const parts: string[] = [];
  if (manip) parts.push(formatHistoryOperation(manip));
  if (enzymes.length > 0) parts.push(enzymes.join(' / '));
  if (Number.isFinite(n1) && Number.isFinite(n2)) {
    parts.push(`${formatInt(n1 + 1)}..${formatInt(n2 + 1)}`);
  } else if (Number.isFinite(n1)) {
    parts.push(`bp ${formatInt(n1 + 1)}`);
  }
  if (parts.length > 0) return parts.join(' · ');
  return Object.entries(summary)
    .map(([k, v]) => `${k}=${v}`)
    .join(', ');
}

/** Count all nodes in a cloning history tree. */
export function countHistoryNodes(node: HistoryNode): number {
  let total = 1;
  for (const child of node.children) total += countHistoryNodes(child);
  return total;
}

function findHistoryNode(node: HistoryNode, id: number): HistoryNode | undefined {
  if (node.id === id) return node;
  for (const child of node.children) {
    const hit = findHistoryNode(child, id);
    if (hit) return hit;
  }
  return undefined;
}

function cleanNodeName(name: string): string {
  return name.replace(/\.dna$/i, '').trim() || name || 'Untitled';
}

/** Prepare a fresh SeqRecord copy from an embedded history ancestor for opening in a new tab. */
export function createAncestorRecord(file: HistoryNodeFile, node: HistoryNode): SeqRecord {
  return {
    ...file.record,
    id: newId(),
    name: cleanNodeName(node.name || file.record.name),
    features: file.record.features.map((f) => ({
      ...f,
      segments: f.segments.map((s) => ({ ...s })),
      qualifiers: f.qualifiers.map((q) => ({ ...q })),
    })),
    primers: file.record.primers.map((p) => ({ ...p })),
    meta: { ...file.record.meta },
  };
}

/** Compact SVG plasmid ring or linear bar showing a molecule's features at a glance. */
function MiniMoleculeGlyph({
  circular,
  seqLength,
  features,
  size = 36,
  showLabel = false,
}: {
  circular: boolean;
  seqLength: number;
  features: readonly Feature[];
  size?: number;
  showLabel?: boolean;
}) {
  const shownFeatures = useMemo(
    () => features.filter((f) => f.type !== 'source' && f.segments.length > 0).slice(0, 28),
    [features],
  );
  const cxPos = size / 2;
  const cyPos = size / 2;

  if (!circular) {
    const pad = Math.max(4, size * 0.1);
    const barW = size - pad * 2;
    const strokeW = Math.max(2, size * 0.06);
    const featH = Math.max(3, size * 0.1);
    return (
      <svg
        width={size}
        height={showLabel ? Math.round(size * 0.65) : size}
        viewBox={`0 0 ${size} ${showLabel ? Math.round(size * 0.65) : size}`}
        aria-hidden="true"
        className={styles.miniGlyph}
      >
        <line
          x1={pad}
          y1={showLabel ? Math.round(size * 0.32) : cyPos}
          x2={size - pad}
          y2={showLabel ? Math.round(size * 0.32) : cyPos}
          stroke="#9aa8a0"
          strokeWidth={strokeW}
          strokeLinecap="round"
        />
        {seqLength > 0
          ? shownFeatures.map((f, idx) => {
              const s = f.segments[0];
              const x1 = pad + (Math.max(0, s.start) / seqLength) * barW;
              const x2 = pad + (Math.min(seqLength, s.end) / seqLength) * barW;
              const w = Math.max(2, x2 - x1);
              const y = (showLabel ? Math.round(size * 0.32) : cyPos) - featH / 2;
              return (
                <rect
                  key={f.id || idx}
                  x={x1}
                  y={y}
                  width={w}
                  height={featH}
                  rx={1.5}
                  fill={featureFill(f)}
                />
              );
            })
          : null}
        {showLabel ? (
          <text
            x={cxPos}
            y={Math.round(size * 0.56)}
            textAnchor="middle"
            fontSize={10}
            fontWeight={600}
            fill="#47544c"
          >
            {formatInt(seqLength)} bp
          </text>
        ) : null}
      </svg>
    );
  }

  const r = size * 0.36;
  const strokeW = Math.max(2.5, size * 0.085);
  const polar = (angleDeg: number) => {
    const rad = ((angleDeg - 90) * Math.PI) / 180;
    return [cxPos + r * Math.cos(rad), cyPos + r * Math.sin(rad)] as const;
  };

  return (
    <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} aria-hidden="true" className={styles.miniGlyph}>
      <circle cx={cxPos} cy={cyPos} r={r} fill="none" stroke="#d5ddd8" strokeWidth={Math.max(1.5, strokeW * 0.6)} />
      {seqLength > 0
        ? shownFeatures.map((f, idx) => {
            const seg = f.segments[0];
            const len = Math.max(1, Math.min(seqLength * 0.96, seg.end - seg.start));
            const a1 = ((seg.start % seqLength) / seqLength) * 360;
            const span = Math.max(5, (len / seqLength) * 360);
            const a2 = a1 + Math.min(span, 350);
            const [x1, y1] = polar(a1);
            const [x2, y2] = polar(a2);
            const largeArc = a2 - a1 > 180 ? 1 : 0;
            return (
              <path
                key={f.id || idx}
                d={`M ${x1.toFixed(2)} ${y1.toFixed(2)} A ${r.toFixed(2)} ${r.toFixed(2)} 0 ${largeArc} 1 ${x2.toFixed(2)} ${y2.toFixed(2)}`}
                fill="none"
                stroke={featureFill(f)}
                strokeWidth={strokeW}
                strokeLinecap="butt"
              />
            );
          })
        : null}
      {showLabel ? (
        <text
          x={cxPos}
          y={cyPos + 4}
          textAnchor="middle"
          fontSize={10.5}
          fontWeight={600}
          fill="#2b352f"
        >
          {formatInt(seqLength)} bp
        </text>
      ) : null}
    </svg>
  );
}

type HistoryMode = 'cloning' | 'session';

export interface HistoryViewProps {
  doc: DocumentState;
}

export function HistoryView({ doc }: HistoryViewProps) {
  const app = useApp.getState();
  const cloningHistory = doc.record.history;
  const undoSteps = doc.history.undo;
  const redoSteps = doc.history.redo;

  const [mode, setMode] = useState<HistoryMode>(cloningHistory ? 'cloning' : 'session');
  const [selectedNodeId, setSelectedNodeId] = useState<number | null>(cloningHistory?.root.id ?? null);
  const [collapsed, setCollapsed] = useState<ReadonlySet<number>>(() => new Set());

  // Reset selection and default tab when switching documents
  useEffect(() => {
    setMode(cloningHistory ? 'cloning' : 'session');
    setSelectedNodeId(cloningHistory?.root.id ?? null);
    setCollapsed(new Set());
  }, [doc.id, cloningHistory]);

  const filesById = useMemo(() => {
    const map = new Map<number, HistoryNodeFile>();
    for (const file of cloningHistory?.files ?? []) map.set(file.id, file);
    return map;
  }, [cloningHistory]);

  const totalCloningNodes = useMemo(
    () => (cloningHistory ? countHistoryNodes(cloningHistory.root) : 0),
    [cloningHistory],
  );

  const selectedNode = useMemo(() => {
    if (!cloningHistory) return undefined;
    const id = selectedNodeId ?? cloningHistory.root.id;
    return findHistoryNode(cloningHistory.root, id) ?? cloningHistory.root;
  }, [cloningHistory, selectedNodeId]);

  const selectedFile = selectedNode ? filesById.get(selectedNode.id) : undefined;
  const isSelectedRoot = !!cloningHistory && selectedNode?.id === cloningHistory.root.id;

  const toggleCollapse = (id: number) => {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  };

  const openAncestor = (node: HistoryNode, file: HistoryNodeFile) => {
    if (!file.record.seq) {
      app.flash(`Ancestor "${cleanNodeName(node.name)}" has no stored sequence bases`, 'error');
      return;
    }
    const copy = createAncestorRecord(file, node);
    openAsNewDocument(copy);
    app.flash(`Opened ancestor "${copy.name}" (${formatInt(copy.seq.length)} bp)`);
  };

  const renderTreeNode = (node: HistoryNode, depth: number) => {
    const isRoot = cloningHistory ? node.id === cloningHistory.root.id : false;
    const file = filesById.get(node.id);
    const features = isRoot ? doc.record.features : (file?.record.features ?? node.features ?? []);
    const primerCount = isRoot ? doc.record.primers.length : (file?.record.primers.length ?? node.primers?.primers.length ?? 0);
    const modified = isRoot ? doc.record.meta.extras?.LastModified : file?.record.meta.extras?.LastModified;
    const isSelected = selectedNode?.id === node.id;
    const hasChildren = node.children.length > 0;
    const isCollapsed = collapsed.has(node.id);
    const canOpen = !isRoot && !!file && file.record.seq.length > 0;
    const summaryText = node.inputSummaries?.length ? formatInputSummary(node.inputSummaries[0]) : null;
    const opLabel = formatHistoryOperation(node.operation);

    return (
      <div key={node.id} className={styles.treeBranch} data-depth={depth}>
        <div
          role="treeitem"
          aria-selected={isSelected}
          aria-expanded={hasChildren ? !isCollapsed : undefined}
          tabIndex={0}
          className={cx(styles.nodeCard, isSelected && styles.nodeCardSelected)}
          onClick={() => setSelectedNodeId(node.id)}
          onDoubleClick={() => {
            if (canOpen && file) openAncestor(node, file);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              setSelectedNodeId(node.id);
            }
          }}
        >
          <div className={styles.nodeExpandCell}>
            {hasChildren ? (
              <button
                type="button"
                className={styles.expandBtn}
                aria-label={`${isCollapsed ? 'Expand' : 'Collapse'} inputs of ${cleanNodeName(node.name)}`}
                onClick={(e) => {
                  e.stopPropagation();
                  toggleCollapse(node.id);
                }}
              >
                {isCollapsed ? <ChevronRight size={14} /> : <ChevronDown size={14} />}
              </button>
            ) : (
              <span className={styles.leafDot} aria-hidden="true" />
            )}
          </div>

          <MiniMoleculeGlyph circular={node.circular} seqLength={node.seqLength} features={features} size={34} />

          <div className={styles.nodeMain}>
            <div className={styles.nodeTitleRow}>
              <span className={styles.nodeName}>{cleanNodeName(node.name)}</span>
              {isRoot ? <span className={styles.badgeCurrent}>Current</span> : null}
              {!isRoot && node.attributes.hideHistory === '1' ? (
                <span className={styles.badgeMuted}>Collapsed in SnapGene</span>
              ) : null}
              <span className={styles.opPill}>{opLabel}</span>
            </div>
            <div className={styles.nodeMetaRow}>
              <span className="hh-mono">{formatInt(node.seqLength)} bp</span>
              <span>·</span>
              <span>{node.circular ? 'Circular' : 'Linear'}</span>
              {features.length > 0 ? (
                <>
                  <span>·</span>
                  <span>{features.length} features</span>
                </>
              ) : null}
              {primerCount > 0 ? (
                <>
                  <span>·</span>
                  <span>{primerCount} primers</span>
                </>
              ) : null}
              {modified ? (
                <>
                  <span>·</span>
                  <span>{modified}</span>
                </>
              ) : null}
              {summaryText ? (
                <>
                  <span>·</span>
                  <span className={styles.nodeSummary}>{summaryText}</span>
                </>
              ) : null}
            </div>
          </div>

          {canOpen && file ? (
            <div className={styles.nodeActions}>
              <Button
                size="sm"
                variant="plain"
                icon={<ExternalLink />}
                aria-label={`Open ${cleanNodeName(node.name)} as new document`}
                onClick={(e) => {
                  e.stopPropagation();
                  openAncestor(node, file);
                }}
              >
                Open
              </Button>
            </div>
          ) : null}
        </div>

        {hasChildren && !isCollapsed ? (
          <div className={styles.childrenList} role="group">
            {node.children.map((child) => renderTreeNode(child, depth + 1))}
          </div>
        ) : null}
      </div>
    );
  };

  const selectedFeatures = useMemo(() => {
    if (!selectedNode) return [];
    const raw = isSelectedRoot ? doc.record.features : (selectedFile?.record.features ?? selectedNode.features ?? []);
    return raw.filter((f) => f.type !== 'source');
  }, [selectedNode, isSelectedRoot, doc.record.features, selectedFile]);

  const selectedPrimerCount = isSelectedRoot
    ? doc.record.primers.length
    : (selectedFile?.record.primers.length ?? selectedNode?.primers?.primers.length ?? 0);
  const selectedReadCount = isSelectedRoot
    ? (doc.record.alignedSequences?.length ?? 0)
    : (selectedFile?.record.alignedSequences?.length ?? 0);
  const selectedModified = isSelectedRoot
    ? doc.record.meta.extras?.LastModified
    : selectedFile?.record.meta.extras?.LastModified;

  return (
    <div className={styles.historyView}>
      <div className={styles.toolbar}>
        <div className={styles.toolbarLeft}>
          <span className={styles.toolbarTitle}>History — {doc.record.name}</span>
          {cloningHistory ? (
            <SegmentedControl
              size="sm"
              aria-label="History mode"
              value={mode}
              onValueChange={(v) => setMode(v as HistoryMode)}
              options={[
                { value: 'cloning', label: `Cloning History (${totalCloningNodes})` },
                { value: 'session', label: `Session Edits (${undoSteps.length})` },
              ]}
            />
          ) : null}
        </div>
        <div className={styles.toolbarRight}>
          <Button size="sm" icon={<Undo2 />} disabled={undoSteps.length === 0} onClick={() => app.undo()}>
            Undo
          </Button>
          <Button size="sm" icon={<Redo2 />} disabled={redoSteps.length === 0} onClick={() => app.redo()}>
            Redo
          </Button>
        </div>
      </div>

      {mode === 'cloning' && cloningHistory && selectedNode ? (
        <div className={styles.cloningLayout}>
          <div className={styles.treePane} role="tree" aria-label="Cloning history tree">
            <div className={styles.treeHeader}>
              <GitBranch size={14} />
              <span>
                {totalCloningNodes} {totalCloningNodes === 1 ? 'molecule' : 'molecules'} · {cloningHistory.files.length}{' '}
                embedded {cloningHistory.files.length === 1 ? 'ancestor' : 'ancestors'}
              </span>
            </div>
            {renderTreeNode(cloningHistory.root, 0)}
          </div>

          <aside className={styles.detailPane} aria-label="Selected history step details">
            <div className={styles.detailHero}>
              <MiniMoleculeGlyph
                circular={selectedNode.circular}
                seqLength={selectedNode.seqLength}
                features={selectedFeatures}
                size={112}
                showLabel
              />
              <div className={styles.detailHeroText}>
                <h3 className={styles.detailTitle}>{cleanNodeName(selectedNode.name)}</h3>
                <div className={styles.detailSubtitle}>{formatHistoryOperation(selectedNode.operation)}</div>
              </div>
              {!isSelectedRoot && selectedFile && selectedFile.record.seq.length > 0 ? (
                <Button
                  size="sm"
                  variant="primary"
                  icon={<ExternalLink />}
                  onClick={() => openAncestor(selectedNode, selectedFile)}
                >
                  Open as New Document
                </Button>
              ) : isSelectedRoot ? (
                <span className={styles.currentHint}>Currently open document</span>
              ) : (
                <span className={styles.currentHint}>No embedded sequence stored for this step</span>
              )}
            </div>

            <dl className={styles.metaGrid}>
              <div>
                <dt>Length</dt>
                <dd className="hh-mono">{formatInt(selectedNode.seqLength)} bp</dd>
              </div>
              <div>
                <dt>Topology</dt>
                <dd>
                  {selectedNode.circular ? 'Circular' : 'Linear'}
                  {selectedNode.strandedness ? ` (${selectedNode.strandedness === 'single' ? 'ssDNA' : 'dsDNA'})` : ''}
                </dd>
              </div>
              <div>
                <dt>Features</dt>
                <dd className="hh-mono">{selectedFeatures.length}</dd>
              </div>
              <div>
                <dt>Primers</dt>
                <dd className="hh-mono">{selectedPrimerCount}</dd>
              </div>
              {selectedReadCount > 0 ? (
                <div>
                  <dt>Aligned Reads</dt>
                  <dd className="hh-mono">{selectedReadCount}</dd>
                </div>
              ) : null}
              {selectedModified ? (
                <div>
                  <dt>Modified</dt>
                  <dd>{selectedModified}</dd>
                </div>
              ) : null}
              {selectedFile ? (
                <div>
                  <dt>Storage</dt>
                  <dd>{selectedFile.bases.kind === 'manipulation' ? 'Edit delta (0x1D)' : 'Compressed DNA (0x01)'}</dd>
                </div>
              ) : null}
            </dl>

            {selectedNode.inputSummaries && selectedNode.inputSummaries.length > 0 ? (
              <section className={styles.detailSection}>
                <h4>Operation Details</h4>
                <ul className={styles.detailList}>
                  {selectedNode.inputSummaries.map((s, idx) => (
                    <li key={idx}>{formatInputSummary(s)}</li>
                  ))}
                </ul>
              </section>
            ) : null}

            {selectedNode.oligos && selectedNode.oligos.length > 0 ? (
              <section className={styles.detailSection}>
                <h4>Oligos / Primers Used ({selectedNode.oligos.length})</h4>
                <ul className={styles.detailList}>
                  {selectedNode.oligos.map((o, idx) => (
                    <li key={idx}>
                      <strong>{o.name || `Oligo ${idx + 1}`}</strong>
                      {o.sequence ? <div className={cx('hh-mono', styles.monoWrap)}>{o.sequence}</div> : null}
                    </li>
                  ))}
                </ul>
              </section>
            ) : null}

            {selectedNode.regeneratedSites && selectedNode.regeneratedSites.length > 0 ? (
              <section className={styles.detailSection}>
                <h4>Regenerated Sites</h4>
                <ul className={styles.detailList}>
                  {selectedNode.regeneratedSites.map((s, idx) => (
                    <li key={idx}>
                      <strong>{s.name}</strong>
                      {s.pos ? ` · bp ${formatInt(Number.parseInt(s.pos, 10) + 1)}` : ''}
                    </li>
                  ))}
                </ul>
              </section>
            ) : null}

            {selectedNode.parameters && selectedNode.parameters.length > 0 ? (
              <section className={styles.detailSection}>
                <h4>Parameters</h4>
                <ul className={styles.detailList}>
                  {selectedNode.parameters.map((p, idx) => (
                    <li key={idx}>
                      <span>{p.name}</span>: <strong className="hh-mono">{p.val}</strong>
                    </li>
                  ))}
                </ul>
              </section>
            ) : null}

            {selectedFeatures.length > 0 ? (
              <section className={styles.detailSection}>
                <h4>Features ({selectedFeatures.length})</h4>
                <ul className={styles.featureChipList}>
                  {selectedFeatures.slice(0, 24).map((f, idx) => (
                    <li key={f.id || idx} className={styles.featureChip}>
                      <span className={styles.featureDot} style={{ background: featureFill(f) }} />
                      <span>{f.name || f.type}</span>
                    </li>
                  ))}
                  {selectedFeatures.length > 24 ? (
                    <li className={styles.featureMore}>+{selectedFeatures.length - 24} more</li>
                  ) : null}
                </ul>
              </section>
            ) : null}
          </aside>
        </div>
      ) : (
        <div className={styles.sessionPane}>
          {!cloningHistory ? (
            <div className={styles.emptyCloningNotice}>
              <HistoryIcon size={14} />
              <span>
                No embedded SnapGene cloning history in this document. Showing edits from the current session.
              </span>
            </div>
          ) : null}
          <div className={styles.tableScroll}>
            <table className={styles.dataTable}>
              <thead>
                <tr>
                  <th>Step</th>
                  <th>Operation</th>
                  <th>Sequence Length</th>
                  <th>Status</th>
                </tr>
              </thead>
              <tbody>
                <tr className={styles.dataTableRowSelected}>
                  <td style={{ fontWeight: 700 }}>Current</td>
                  <td style={{ fontWeight: 600 }}>
                    {doc.record.name} ({doc.record.topology})
                  </td>
                  <td className="hh-mono">{formatInt(doc.record.seq.length)} bp</td>
                  <td>{isDirty(doc) ? 'Edited (Unsaved)' : 'Saved / Initial'}</td>
                </tr>
                {[...undoSteps].reverse().map((step, idx) => (
                  <tr key={`u-${idx}`}>
                    <td>-{idx + 1}</td>
                    <td>{step.label}</td>
                    <td className="hh-mono">{formatInt(step.record.seq.length)} bp</td>
                    <td>Undo available</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
}
