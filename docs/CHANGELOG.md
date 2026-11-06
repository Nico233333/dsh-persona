# Changelog

All notable changes to **dsh-persona**. The format follows
[Keep a Changelog](https://keepachangelog.com/) and the project adheres to
[Semantic Versioning](https://semver.org/).

## [1.7.0] — 2026-11-07

Closed-loop and usability pass after a full review.

### Fixed
- **Settings did not save `enrichFromWeb`**: the client only submitted the budget
  and subagent flags, so the “web enrichment” checkbox was a no-op. All four
  fields (`maxRenderedChars`, `inheritToSubagents`, `enrichFromWeb`, `audit`)
  are now submitted together, with a single “保存设置” action and an unsaved hint.
- **Toast severity**: failures used the success colour. Toasts now distinguish
  success / error / info, and errors stay 6 s.
- **Host error messages**: the client surfaced error codes (`no-work`) instead of
  the host’s human-readable message.

### Added
- **Draft editing**: drafts open in the card editor (`GET /card` resolves drafts;
  `saveCard` routes to `updateDraft`), hidden enrichment/history for drafts.
- **Version history**: every card save archives the previous version under
  `history/<id>/` (last 10 per card); the editor lists versions and restores one
  (the restore itself is undoable).
- **Full-text search** across name, description, tags, section bodies and lore
  (`GET /search?q=`), debounced in the client with a local first-paint filter.
- **Restore policies**: importing a backup can copy, skip or overwrite cards with
  the same display name (`importCards.onConflict`).
- **Import progress + cancel** for multi-file imports, and cancel for enrichment.
- **Direct mount** from the card tile (“挂载”), alongside the existing login box.
- **Dirty-guard**: leaving the editor with unsaved changes asks for confirmation.
- **History-aware cleanup**: deleting a card only removes its image / split plan
  when no remaining card or draft still references it.

### Changed
- Card export filenames use the character name instead of the internal id.
- Tag chips collapse to ten entries with a “more” toggle.
- The quick-panel placeholder explains that pasting a long text creates a card.

## [1.6.0] — 2026-11-07

- Card avatars: PNG imports keep the original image (`images/`, `avatar: img:<id>`).
- Source display: `sources` and `source.work` in the card frontmatter, shown in
  the editor with clickable URLs.
- Drafts are enriched from the web on promotion when the recorded work is known.
- Batch actions: multi-select delete, “save all drafts”, ensemble cards
  (`combineCards`).
- PDF import: `/ToUnicode` CMap support for CID fonts.

## [1.5.1] — 2026-11-07

- Cards containing `{{user}}` / `{{char}}` placeholders no longer break prompt
  assembly: placeholders are neutralised at render time, the stored text is kept.

## [1.5.0] — 2026-11-07

- Known-IP enrichment: web search + model merge for thin cards, with cited source
  URLs; optional per-card “联网补全” button.

## [1.4.0] — 2026-11-07

- Content-driven import for HTML, RTF, PDF, ODT, EPUB and ZIP bundles.

## [1.3.0] — 2026-11-07

- Every import is normalised by the current default model; DOCX support.

## [1.2.0] — 2026-11-07

- Group cards are split into per-character drafts by the model, using the recorded
  `character_book`.

## [1.1.0] — 2026-11-07

- Multi-character illustration split (`persona_split_image`): AI bounding boxes,
  one draft per character, background kept as a shared lore entry.

## [1.0.2] — 2026-11-07

- Quick mount/unmount panel in the conversation window.

## [1.0.1] — 2026-11-07

- Universal import entry: SillyTavern PNG/JSON, Markdown and plain text from the
  login page and file upload.

## [1.0.0] — 2026-11-06

- First stable release: global login, per-card prompt injection, preferences,
  backup/restore, audit log, SillyTavern export, drag-and-drop, multi-window sync.

## [0.5.0 – 0.8.0] — 2026-11-06

- Single-login hub (login → cards → drafts → settings), card editor with live
  preview, entry consolidation, keyword lore selection, card
  create/delete/import/export, search/tag/sort.

## [0.1.0] — 2026-11-04

- Initial plugin: user-level card store, prompt section, read-only agent tools,
  persona panel and settings page.

[1.7.0]: https://github.com/Nico233333/dsh-persona/compare/v1.6.0...v1.7.0
