/**
 * A small Markdown renderer for assistant answers.
 *
 * Handles fenced code, headings, lists, quotes, bold, italics, inline code and
 * links. Output is width-bounded and styled by us, so model output cannot
 * smuggle escape sequences into the terminal.
 *
 * @module examples/ui/markdown
 */

import {
  bold,
  clip,
  cyan,
  dim,
  gray,
  identity,
  italic,
  paint,
  sanitize,
  type Style,
  type StyledChar,
  toStyled,
  underline,
  visibleWidth,
  wrapStyled,
} from './ansi.ts'

const INLINE_RE = /(`[^`\n]+`|\*\*[^*\n]+\*\*|__[^_\n]+__|\*[^*\n]+\*|_[^_\n]+_|~~[^~\n]+~~|\[[^\]\n]+\]\([^)\s]+\))/g

function inlineTokens(text: string): StyledChar[] {
  const chars: StyledChar[] = []
  let last = 0
  for (const match of text.matchAll(INLINE_RE)) {
    const index = match.index ?? 0
    if (index > last) chars.push(...toStyled(text.slice(last, index)))
    const token = match[0]
    if (token.startsWith('`')) {
      chars.push(...toStyled(token.slice(1, -1), cyan))
    } else if (token.startsWith('**') || token.startsWith('__')) {
      chars.push(...toStyled(token.slice(2, -2), bold))
    } else if (token.startsWith('~~')) {
      chars.push(...toStyled(token.slice(2, -2), dim))
    } else if (token.startsWith('[')) {
      const link = /^\[([^\]]+)\]\(([^)\s]+)\)$/.exec(token)
      if (link) {
        chars.push(...toStyled(link[1], underline))
        chars.push(...toStyled(` ${link[2]}`, gray))
      } else {
        chars.push(...toStyled(token))
      }
    } else {
      chars.push(...toStyled(token.slice(1, -1), italic))
    }
    last = index + token.length
  }
  if (last < text.length) chars.push(...toStyled(text.slice(last)))
  return chars
}

function withPrefix(tokens: StyledChar[], width: number, first: string, rest = first): string[] {
  const prefixWidth = visibleWidth(first)
  const rows = wrapStyled(tokens, Math.max(1, width - prefixWidth))
  return rows.map((row, index) => {
    const prefix = index === 0 ? first : rest
    return prefix + paint(row)
  })
}

const HEADING: Style = text => bold(cyan(text))
const QUOTE: Style = text => dim(text)

/**
 * Render Markdown to width-bounded, styled terminal lines. Widths account for
 * CJK characters. Blank lines are preserved but consecutive blanks collapse.
 */
export function renderMarkdown(text: string, width: number): string[] {
  const lines: string[] = []
  let inFence = false
  let fenceLang = ''

  const push = (line: string, blank = false): void => {
    if (blank && lines.length > 0 && lines[lines.length - 1] === '') return
    lines.push(line)
  }

  for (const raw of sanitize(text).split('\n')) {
    const fence = /^\s*```+\s*(\S*)/.exec(raw)
    if (fence) {
      if (!inFence) {
        inFence = true
        fenceLang = fence[1] ?? ''
        push(dim(`╭─${fenceLang ? ` ${fenceLang} ` : ''}${'─'.repeat(Math.max(0, width - 4 - fenceLang.length))}`))
      } else {
        inFence = false
        push(dim(`╰${'─'.repeat(Math.max(0, width - 1))}`))
      }
      continue
    }

    if (inFence) {
      push(`${dim('│')} ${cyan(clip(raw, Math.max(1, width - 2)))}`)
      continue
    }

    if (raw.trim() === '') {
      push('', true)
      continue
    }

    const heading = /^(#{1,6})\s+(.*)$/.exec(raw)
    if (heading) {
      const text = heading[2].replace(/\s+#+\s*$/, '')
      for (const line of withPrefix(inlineTokens(text), width, '', '')) push(HEADING(line))
      continue
    }

    if (/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/.test(raw)) {
      push(dim('─'.repeat(Math.max(1, width))))
      continue
    }

    const quote = /^\s*>\s?(.*)$/.exec(raw)
    if (quote) {
      for (const line of withPrefix(inlineTokens(quote[1]), width, `${gray('│')} `, `${gray('│')} `)) {
        push(QUOTE(line))
      }
      continue
    }

    const bullet = /^(\s*)([-*+])\s+(.*)$/.exec(raw)
    if (bullet) {
      const indent = ' '.repeat(Math.min(bullet[1].length, 8))
      const marker = `${cyan('•')} `
      for (const line of withPrefix(inlineTokens(bullet[3]), width, indent + marker, indent + '  ')) push(line)
      continue
    }

    const numbered = /^(\s*)(\d+[.)])\s+(.*)$/.exec(raw)
    if (numbered) {
      const indent = ' '.repeat(Math.min(numbered[1].length, 8))
      const marker = `${numbered[2]} `
      for (const line of withPrefix(inlineTokens(numbered[3]), width, indent + marker, indent + ' '.repeat(marker.length))) {
        push(line)
      }
      continue
    }

    const row = withPrefix(inlineTokens(raw), width, '', '')
    for (const line of row) push(line)
  }

  if (inFence) push(dim(`╰${'─'.repeat(Math.max(0, width - 1))}`))
  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  return lines
}

/** Render one line of inline markdown (used by pickers and status text). */
export function renderInline(text: string): string {
  return paint(inlineTokens(text).map(item => ({ ...item, style: item.style === identity ? identity : item.style })))
}
