/**
 * Fuzzy matching for slash-command and argument completion.
 *
 * Matches when every query character appears in order (not necessarily
 * consecutive) and scores consecutive / word-boundary hits higher. Adapted
 * from pi's `packages/tui/src/fuzzy.ts` (MIT).
 *
 * @module examples/ui/fuzzy
 */

export interface FuzzyMatch {
  matches: boolean
  score: number
}

/** Score one query against one candidate; lower is better. */
export function fuzzyMatch(query: string, text: string): FuzzyMatch {
  const needles = query.toLowerCase()
  const haystack = text.toLowerCase()
  if (needles.length === 0) return { matches: true, score: 0 }
  if (needles.length > haystack.length) return { matches: false, score: 0 }

  let queryIndex = 0
  let score = 0
  let lastMatch = -1
  let consecutive = 0
  while (queryIndex < needles.length) {
    const index = haystack.indexOf(needles[queryIndex]!, lastMatch + 1)
    if (index === -1) return { matches: false, score: 0 }
    const boundary = index === 0 || /[\s\-_./:]/.test(haystack[index - 1]!)
    if (lastMatch === index - 1) {
      consecutive += 1
      score -= consecutive * 5
    } else {
      consecutive = 0
      if (lastMatch >= 0) score += (index - lastMatch - 1) * 2
    }
    if (boundary) score -= 10
    score += index * 0.1
    lastMatch = index
    queryIndex += 1
  }
  if (needles === haystack) score -= 100
  return { matches: true, score }
}

/** Filter and sort candidates by fuzzy score, best first. `getText` may return
 * several fields per item; the best-scoring field wins. */
export function fuzzyFilter<T>(items: T[], query: string, getText: (item: T) => string | string[]): T[] {
  if (!query.trim()) return items
  const tokens = query.trim().split(/[\s/]+/).filter(Boolean)
  if (tokens.length === 0) return items
  const scored: { item: T; score: number; index: number }[] = []
  items.forEach((item, index) => {
    const fields = getText(item)
    const candidates = Array.isArray(fields) ? fields : [fields]
    let total = 0
    for (const token of tokens) {
      let best: FuzzyMatch | undefined
      for (const candidate of candidates) {
        const match = fuzzyMatch(token, candidate)
        if (match.matches && (!best || match.score < best.score)) best = match
      }
      if (!best) return
      total += best.score
    }
    scored.push({ item, score: total, index })
  })
  return scored.sort((a, b) => a.score - b.score || a.index - b.index).map(entry => entry.item)
}

/** Return the best substring match ranges for highlighting (best effort). */
export function fuzzyRanges(query: string, text: string): [number, number][] {
  const needles = query.toLowerCase()
  const haystack = text.toLowerCase()
  const ranges: [number, number][] = []
  let queryIndex = 0
  let start = -1
  for (let index = 0; index < haystack.length && queryIndex < needles.length; index++) {
    if (haystack[index] !== needles[queryIndex]) {
      if (start >= 0) {
        ranges.push([start, index])
        start = -1
      }
      continue
    }
    if (start < 0) start = index
    queryIndex += 1
    if (queryIndex === needles.length) ranges.push([start, index + 1])
  }
  return ranges
}

/** A catalog entry that can be prefix- or fuzzy-ranked. */
export interface RankableCommand {
  name: string
  aliases?: string[]
}

/** Prefix matches first, then fuzzy matches, preserving catalog order overall. */
export function rankCommands<T extends RankableCommand>(commands: T[], query: string): T[] {
  const needle = query.toLowerCase()
  if (!needle) return commands
  const prefix: T[] = []
  const rest: T[] = []
  for (const command of commands) {
    const names = [command.name, ...command.aliases ?? []]
    if (names.some(name => name.toLowerCase().startsWith(needle))) prefix.push(command)
    else rest.push(command)
  }
  return [
    ...prefix,
    ...fuzzyFilter(rest, needle, command => [command.name, ...command.aliases ?? []]),
  ]
}
