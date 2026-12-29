/** Match Room names exactly or tolerate one missing, extra, or mistyped letter.
 * Short queries stay exact so a broad one-letter guess cannot surface unrelated Rooms.
 */
export function roomNameMatches(query: string, name: string): boolean {
  return createRoomNameMatcher(query)(name)
}

export function createRoomNameMatcher(query: string): (name: string) => boolean {
  const needle = query.trim().normalize('NFKC').toLocaleLowerCase()
  if (!needle) return () => true
  const wanted = Array.from(needle)
  const midpoint = Math.floor(wanted.length / 2)
  const left = wanted.slice(0, midpoint).join('')
  const right = wanted.slice(midpoint).join('')

  return (name) => {
    const haystack = name.normalize('NFKC').toLocaleLowerCase()
    if (haystack.includes(needle)) return true
    if (wanted.length < 4 || wanted.length > 80) return false
    // A single insertion, deletion, or substitution leaves one half intact.
    if (!haystack.includes(left) && !haystack.includes(right)) return false
    const candidate = Array.from(haystack)
    return candidate.length <= 160 && matchesWithinOneEdit(wanted, candidate)
  }
}

function matchesWithinOneEdit(wanted: string[], candidate: string[]): boolean {
  // Approximate substring Levenshtein distance: the zero-cost first row lets
  // the query match any part of a multiword Room name without a fuzzy index.
  let previous = new Array<number>(candidate.length + 1).fill(0)
  for (let i = 1; i <= wanted.length; i++) {
    const current = new Array<number>(candidate.length + 1)
    current[0] = i
    for (let j = 1; j <= candidate.length; j++) {
      const substitution = previous[j - 1] + (wanted[i - 1] === candidate[j - 1] ? 0 : 1)
      current[j] = Math.min(current[j - 1] + 1, previous[j] + 1, substitution)
    }
    previous = current
  }
  return previous.some(distance => distance <= 1)
}
