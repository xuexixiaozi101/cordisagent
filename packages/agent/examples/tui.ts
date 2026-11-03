/**
 * Backwards-compatible re-export of the new UI toolkit.
 *
 * The chat application now lives in `./ui/`; this module keeps older imports
 * (`./tui.ts`) working.
 *
 * @module examples/tui
 */

export * from './ui/ansi.ts'
export * from './ui/terminal.ts'
