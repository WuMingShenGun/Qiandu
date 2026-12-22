# Warm Paper / Editorial UI Design Decisions

> Archived primary-source prototype branch: `prototype/warm-paper-ui` (commit `e986bc119c9c10e615485ebf72b0567bd6303a89`).
> Production code is rewritten cleanly on top of these validated tokens and layout decisions—do not copy prototype fixtures or the throwaway switcher into production routes.

## Approved Layout Combination

- **Bookshelf (`#/`) → Variant A（书房网格与双栏工作台风格书架）**:
  - Minimal horizontal top bar: Qiandu brand mark, active routes (Bookshelf, Notes, Review, Import PDF, Settings), search/filter, and light/dark theme toggle. Knowledge Graph appears on book detail only when its capability, authorization, mode, and structure requirements are met.
  - Calm editorial "Continue Reading" hero strip for the most recent book (book jacket, title, current chapter & printed page, progress bar, primary continue action).
  - Clean responsive book cover grid displaying reading mode (`认知理解` / `阅读体悟`), reading progress, and outbound-content authorization status.

- **Reading Workbench (`#/books/:bookId/read`) → Variant C（沉浸无干扰禅读工作台）**:
  - Full-height warm paper reading canvas with whisper-thin, low-distraction top/edge controls (auto-receding / unobtrusive until hovered or toggled) so the PDF page commands visual focus.
  - Slide-over non-persistent Chapter Outline drawer (left) and collapsible/resizable Reading Sidebar / overlay drawer (right, collapsed by default).
  - Right-margin **dual thin tracks** beside the PDF page: inner track for short vertical margin-note ticks (merging adjacent notes with count badge), outer track reserved with clean clearance for P1 cognitive checkpoint argument-cluster range brackets.
  - Narrow viewports (`< 768px`, tested at `720px`) switch the reading panel to a 45%-height bottom drawer with drag handle so the top 3–4 lines of原文 remain visible above it.
  - Single root scroll container per screen, Escape/focus-trap modal behavior, and IME `composition` protection on inputs.

## Design Tokens & Themes (`apps/web/src/styles/index.css`)

- **Default Light Warm Paper**: `--qiandu-paper: #faf8f2`, `--qiandu-surface: #fffdf8`, `--qiandu-wash: #f1ede3`, `--qiandu-ink: #2f2c26`, `--qiandu-muted: #746e63`, `--qiandu-border: #dfdacd`, `--qiandu-accent: #a34426`, `--qiandu-sage: #496759`.
- **Dark Eye-Care Theme (`[data-theme="dark"]`)**: warm charcoal surfaces (`#262420` / `#302d28` / `#3a362e`) with warm ivory ink (`#eee8d9`) and soft terracotta accent (`#eda888`).
- **Dark-Mode PDF Rendering Toggle (`[data-theme="dark"][data-dim="true"]`)**: switches PDF pages between Original (`原色`) and Soft Dimming (`柔和调暗`, e.g., warm sepia/brightness/contrast filter on rendered PDF canvases) without altering the underlying PDF bytes.
