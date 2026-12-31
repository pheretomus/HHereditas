# HHereditas — Project Status & Notes

> Historical early-build specs and review logs are archived under `docs/progress/`.

## Current State (`v0.1.7`)

- **Core engine (`packages/core`)**: Complete pure-TypeScript implementation covering GenBank/ApE/FASTA/SnapGene `.dna` full-fidelity I/O (including cloning history `0x07`/`0x0B`, ZTR chromatograms `0x10`/`0x12`, BGZF BAM `0x1B`, base colors `0x14`, enzyme settings `0x0D`/`0x0E`/`0x1C`, search history `0x23`, folding cache `0x22`), restriction enzymes & virtual gel, primer analysis, Sanger reference alignment (`sanger-aligner.ts`), and cloning operations.
- **UI & Viewer (`packages/ui`, `packages/viewer`)**: Design system, circular & linear maps, virtualized sequence view (with per-strand Color Bases), virtual gel view, and aligned chromatogram trace panel (`AlignedReadsPanel`).
- **Desktop app (`apps/desktop`)**: Tauri 2 desktop application for Windows, macOS, and Linux with native file associations, drag-and-drop, in-app signed updater, first-class `.dna`/`.gb`/`.fasta` save and export, SnapGene-style Feature/Primer editors, cloning wizards, Color Bases, per-document enzyme settings, and the SnapGene cloning history tree viewer (`HistoryView`).
- **Platform scope**: Desktop only (Windows, macOS, Linux). The experimental Android viewer workspace has been removed.

## Useful Commands

```bash
npm run typecheck
npm test
npm run dev
npm run tauri dev -w @hhereditas/desktop
```

See [`docs/DEVELOPMENT.md`](DEVELOPMENT.md) for full setup, test oracle, and release instructions.
