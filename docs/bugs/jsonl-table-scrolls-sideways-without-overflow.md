# JSONL Table Scrolls Sideways Without Overflow

- Fixed: 2026-12-01 15:27:05 UTC (+0000)
- Pre-fix commit: `611e2e8ad126e98b7959a16be8bbe4a6f40a453e`

## Symptom

The JSONL table showed a horizontal scrollbar with a thumb as wide as its track, although every column
fit in the view. It depended on the window width and appeared only with a display scale other than 100%.

## Root Cause

`layoutColumns` set the grid's width in pixels so that its columns and the trailing filler added up to
`scroll.clientWidth`. That property is rounded to a whole number, but with a scaled display the content
box has a fractional width. Whenever the width was rounded up, the grid was a fraction of a pixel wider
than the view, which is enough for Chromium to show the scrollbar. `scrollWidth` is rounded as well, so
it still equaled `clientWidth`.

The table's own modules were run in Chromium with real `--force-device-scale-factor` values while the view was
widened one device pixel at a time. Of 40 widths, 0 showed the scrollbar at a scale of 1, 4 at 1.1, 8 at
1.25, 10 at 1.333, 14 at 1.5, 11 at 1.75, and 20 at 2. Viewport emulation does not reproduce it, because
it keeps CSS widths whole.

## Changes

- `public/css/style.css`: the grid is `width: 100%`.
- `public/js/jsonl-table.mjs`: the filler column has no width, so the browser gives it the exact rest.
  The grid gets a minimum width only when its columns do not fit.
- `public/js/jsonl-columns.mjs`: `columnWidths` returns only the widths; the unused filler is gone.
- `test/jsonl-columns.test.js`: adjusted to the new return value.

After the change, the scrollbar appeared at none of the 280 widths. At 540 further widths, including the
point where the columns stop fitting, it appeared exactly when the columns did not fit.
