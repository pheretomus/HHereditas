<div align="center">
  <img src="tools/icon/icon.png" width="96" height="96" alt="HHereditas logo" />
  <h1>HHereditas</h1>
  <p><strong>Free, offline desktop DNA sequence viewer and molecular cloning designer</strong></p>
  <p>
    <a href="https://github.com/pheretomus/HHereditas/releases/latest">
      <img src="https://img.shields.io/github/v/release/pheretomus/HHereditas?label=download&style=flat-square" alt="Latest Release" />
    </a>
    <a href="https://github.com/pheretomus/HHereditas/actions/workflows/ci.yml">
      <img src="https://img.shields.io/github/actions/workflow/status/pheretomus/HHereditas/ci.yml?branch=main&label=CI&style=flat-square" alt="CI Status" />
    </a>
    <img src="https://img.shields.io/badge/platforms-Windows%20%7C%20macOS%20%7C%20Linux-blue?style=flat-square" alt="Platforms" />
  </p>
</div>

---

## Download & Install

Prebuilt desktop installers for Windows, macOS, and Linux are published on the [**Releases**](https://github.com/pheretomus/HHereditas/releases/latest) page.

| Platform | Installer |
| :--- | :--- |
| **Windows (x64)** | `.msi` or `-setup.exe` |
| **macOS (Apple Silicon)** | `_aarch64.dmg` |
| **macOS (Intel)** | `_x64.dmg` |
| **Linux (x64)** | `.AppImage`, `.deb`, or `.rpm` |

- **Automatic Updates**: Installed apps check GitHub Releases on launch and offer signed in-app updates automatically.
- **First Launch (Unsigned Builds)**:
  - **macOS**: Right-click the app and choose **Open** (Gatekeeper).
  - **Windows**: Click **More info → Run anyway** (SmartScreen).

---

## Features

### Sequence Visualization & Editing
- **Circular Plasmid Map, Linear Map & Split View**: Synchronized zoom, selection, rotation, enzyme labels, feature arrows, primer bindings, ORF tracks, inline centre plasmid renaming (with Windows/coding-safe validation & automatic file-name sync), and standalone **Export Map (`.png` / `.svg`)**.
- **Virtualized Double-Stranded Sequence View**: Handles large genomes smoothly with 6-frame translations, ORF detection, base numbering, and SnapGene-compatible per-strand **Color Bases** highlighting.
- **Interactive Tables**: Dedicated tabs for **Map**, **Sequence**, **Enzymes** (including per-document enzyme sets and show/hide enzymes), **Features**, **Primers**, and **History**.
- **Light & Dark Themes** with native OS file associations, drag-and-drop opening, and single-instance window management.

### File Format Compatibility
- **SnapGene (`.dna`)** — First-class open, in-place save (`Ctrl/Cmd+S`), and export while preserving binary packets:
  - DNA topology/methylation flags, features & qualifiers, primers & binding sites, notes & references
  - Per-document enzyme sets & hidden enzymes (`0x0D` / `0x0E` / `0x1C`)
  - Per-base colors (`0x14`), aligned reads & embedded ZTR traces (`0x10` / `0x11` / `0x12` / `0x1B`)
  - Search history (`0x23`), folding cache (`0x22`), and cloning history trees with embedded ancestors (`0x07` / `0x0B`)
- **GenBank** (`.gb`, `.gbk`, `.genbank`, `.gbff`), **ApE** (`.ape`), and **FASTA** (`.fa`, `.fasta`, `.fna`, `.fas`, `.ffn`).
- **Sanger Chromatograms**: `.ab1`, `.scf`, and `.ztr`.

### Sanger Alignment & Chromatogram Viewer
- Pure-TypeScript reference alignment engine (`Align with:`) supporting `.ab1`, `.scf`, and `.ztr` traces, circular origin wrap-around, large insertions/deletions, quality trimming, and a synchronized 4-channel chromatogram trace panel.

### Molecular Cloning & Primer Tools
- **Cloning Workflows**: PCR simulation, restriction digest & calibrated virtual agarose gel, 1- and 2-enzyme restriction cloning, ligation, Gibson Assembly (with automated primer design and NEBuilder DNA amount calculations), Golden Gate (Type IIS), site-directed mutagenesis (SDM), oligo annealing, In-Fusion, and TOPO-TA cloning.
- **Primer & Feature Editors**: SnapGene-style dialogs, copy/paste primers, SantaLucia Tm calculation, hairpin/dimer secondary-structure checks, common feature detection, and back-translation / codon optimization.
- **Cloning History Viewer**: Inspect SnapGene cloning genealogy trees (`History` tab) with miniature circular/linear SVG previews, operation summaries, oligos, and one-click **Open as New Document** for embedded ancestor molecules, alongside in-session Undo/Redo history.

---

## Repository Structure

| Path | Package / Role |
| :--- | :--- |
| [`packages/core`](packages/core) | `@hhereditas/core` — pure-TypeScript sequence engine (file I/O, enzymes, primers, alignment, cloning, virtual gel). Zero DOM/Node dependencies. |
| [`packages/ui`](packages/ui) | `@hhereditas/ui` — design tokens and accessible UI primitives (`radix-ui`, `lucide-react`). |
| [`packages/viewer`](packages/viewer) | `@hhereditas/viewer` — interactive circular/linear maps, virtualized sequence editor, virtual gel, and chromatogram alignment viewer. |
| [`apps/desktop`](apps/desktop) | `@hhereditas/desktop` — Tauri 2 + React 19 + Vite 8 desktop application (`src/` + Rust shell in `src-tauri/`). |
| [`docs`](docs) | Developer guide, alignment engine design notes, and SnapGene binary format reference. |
| [`tools`](tools) | Python scientific test oracles (`tools/oracle/`) and app icon generator (`tools/icon/`). |

---

## Building from Source

Requires **Node.js 22+**. Native desktop builds also require **Rust** and the [Tauri 2 prerequisites](https://v2.tauri.app/start/prerequisites/) (see [`docs/DEVELOPMENT.md`](docs/DEVELOPMENT.md) for platform-specific setup).

```bash
# Install workspace dependencies
npm install

# Run in browser dev mode at http://localhost:1420 (no Rust required)
npm run dev

# Run the native Tauri desktop app
npm run tauri dev -w @hhereditas/desktop

# Build installers for the current OS
npm run tauri build -w @hhereditas/desktop

# Typecheck and run all unit tests across workspaces
npm run typecheck
npm test
```

---

## Documentation

- [`docs/DEVELOPMENT.md`](docs/DEVELOPMENT.md) — environment setup, everyday commands, component gallery, scientific test oracles, release workflow, and coordinate conventions.
- [`docs/ALIGN_ENGINE_DESIGN.md`](docs/ALIGN_ENGINE_DESIGN.md) — reference alignment engine design and benchmark notes.
- [`docs/SNAPGENE_ALIGN_ARCHITECTURE.md`](docs/SNAPGENE_ALIGN_ARCHITECTURE.md) — SnapGene alignment architecture and `.dna` binary container packet specification.
