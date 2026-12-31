import { describe, it, expect } from 'vitest'
import type { ChannelMessage } from '../types/card'
import { SPOILER_MASK, replyExcerpt, quoteOf, unresolvedQuote, refreshQuotes, excerptParts, withoutThread, displayedQuote, replySources, ReferenceReads, missingReplySource } from './replies'

const msg = (over: Partial<ChannelMessage> = {}): ChannelMessage => ({
  id: 'm1', channel: 'b:cafe', kind: 'message', body: 'Roaster wants +8%', authorName: 'Mika', authorRef: 'r-mika',
  mine: false, cardId: null, createdAt: '2026-10-01T09:00:00.000Z', ...over,
})

// The same cases the Worker's test reads (test/inline-reply.test.js): the
// bar over the composer quotes a message exactly as the reply will.
describe('replyExcerpt', () => {
  it('puts it on one line and cuts it with an ellipsis', () => {
    expect(replyExcerpt('one\n\ntwo   three')).toBe('one two three')
    expect(replyExcerpt('x'.repeat(200))).toBe(`${'x'.repeat(119)}…`)
    expect(replyExcerpt('x'.repeat(120))).toBe('x'.repeat(120))
    // An emoji is not split in two by the cut.
    expect(Array.from(replyExcerpt('😀'.repeat(130)))).toHaveLength(120)
  })

  it('hides every spoiler, even one the cut would have halved', () => {
    expect(replyExcerpt('a ||b|| c ||d|| f')).toBe(`a ${SPOILER_MASK} c ${SPOILER_MASK} f`)
    const long = replyExcerpt(`${'a'.repeat(110)} ||the secret that runs past the cut||`)
    expect(long).not.toContain('secret')
    expect(long).not.toContain('||')
  })

  it('reads a spoiler as the renderer does: within one line, never across two', () => {
    expect(replyExcerpt('a ||b\nc|| d')).toBe('a ||b c|| d')
    // Bars on two lines must not pair up and leave the real one showing.
    expect(replyExcerpt('a || b\n||the secret|| c')).toBe(`a || b ${SPOILER_MASK} c`)
  })

  it('reads code before the lines are joined', () => {
    expect(replyExcerpt('```\nif (a || b) {}\nx || y\n``` ok')).toBe('``` if (a || b) {} x || y ``` ok')
    // Two stray backticks on different lines are not code, and protect
    // nothing between them.
    expect(replyExcerpt('use the ` key\n||the butler did it|| not the ` one')).toBe(`use the \` key ${SPOILER_MASK} not the \` one`)
    // A backtick inside a link opens no code either.
    expect(replyExcerpt('see https://x.test/`a ||b|| c`')).toBe(`see https://x.test/\`a ${SPOILER_MASK} c\``)
  })

  it('reads bars inside code as code, not as a spoiler', () => {
    expect(replyExcerpt('run `a || b` then ||c||')).toBe(`run \`a || b\` then ${SPOILER_MASK}`)
    expect(replyExcerpt('```if (a || b) {}``` ok')).toBe('```if (a || b) {}``` ok')
    expect(replyExcerpt('a || b')).toBe('a || b')
  })

  it('names a file when there are no words', () => {
    expect(replyExcerpt('', 'plan.pdf')).toBe('📎 plan.pdf')
    expect(replyExcerpt('see this', 'plan.pdf')).toBe('see this')
    expect(replyExcerpt(null)).toBe('')
  })
})

describe('quoteOf', () => {
  it('quotes a teammate by name and ref, the AI by neither', () => {
    expect(quoteOf(msg({ body: 'the code is ||1234||' }))).toEqual({
      id: 'm1', kind: 'message', authorName: 'Mika', authorRef: 'r-mika', excerpt: `the code is ${SPOILER_MASK}`, source: { channel: 'b:cafe', body: 'the code is ||1234||', lang: undefined, fileName: null }, deleted: false,
    })
    expect(quoteOf(msg({ kind: 'ai', authorName: null, authorRef: null }))).toMatchObject({ kind: 'ai', authorName: null, authorRef: null })
  })

  it('says only that an unsent message is gone', () => {
    expect(quoteOf(msg({ deleted: true, body: '' }))).toEqual({ id: 'm1', kind: null, authorName: null, authorRef: null, excerpt: '', deleted: true })
  })

  it('names the first file of a message that is only files', () => {
    const file = { id: 'f1', name: 'menu.png', type: 'image/png', size: 10, url: '/f1' }
    expect(quoteOf(msg({ body: '', files: [file] })).excerpt).toBe('📎 menu.png')
  })
})

it('keeps only the latest masked preview for delayed replies after paging', () => {
  const edit = unresolvedQuote(msg({ body: 'edited ||secret||', contentVersion: 2 }))
  expect(edit.quote.excerpt).toBe('edited ████')
  expect(edit.quote.source).toBeUndefined()
  expect(unresolvedQuote(msg({ contentVersion: 1 }), edit)).toBe(edit)
  const removed = unresolvedQuote(msg({ deleted: true }), edit)
  expect(removed.quote).toMatchObject({ deleted: true, excerpt: '' })
  expect(unresolvedQuote(msg({ contentVersion: 3 }), removed)).toBe(removed)
})

describe('refreshQuotes', () => {
  const original = msg()
  const reply = msg({ id: 'm2', body: 'too much', authorName: 'Toru', authorRef: 'r-toru', replyTo: quoteOf(original) })
  const other = msg({ id: 'm3', body: 'unrelated' })

  it('brings an edit into every reply that quotes it', () => {
    const next = refreshQuotes([original, reply, other], { ...original, body: 'Roaster wants +6%', editedAt: '2026-10-01T09:05:00.000Z' })
    expect(next[1].replyTo?.excerpt).toBe('Roaster wants +6%')
    expect(next[2]).toBe(other)
  })

  it('marks the quote gone once the original is unsent', () => {
    const next = refreshQuotes([reply, other], { ...original, deleted: true, body: '' })
    expect(next[0].replyTo).toMatchObject({ id: 'm1', deleted: true, excerpt: '', authorName: null })
  })

  it('updates masked excerpts without exposing the body or restoring a deleted quote', () => {
    const masked = { ...reply, replyTo: { ...quoteOf(original), source: undefined } }
    const edit = { ...original, body: 'new ||hidden||' }
    const next = refreshQuotes([masked, reply], edit)
    for (const row of next) {
      expect(row.replyTo?.excerpt).toBe('new ████')
      expect(row.replyTo?.source).toBeUndefined()
    }
    const gone = refreshQuotes(next, { ...original, deleted: true })
    expect(refreshQuotes(gone, edit)[0].replyTo?.deleted).toBe(true)
  })

  it('hands back the same list when nothing quotes the message', () => {
    const list = [original, other]
    expect(refreshQuotes(list, { ...other, body: 'changed' })).toBe(list)
  })
})

describe('withoutThread', () => {
  it('takes an unsent message and the replies of its thread shown in the conversation too', () => {
    const parent = msg({ id: 'p1' })
    const shared = msg({ id: 'r1', parentId: 'p1', alsoChannel: true })
    const elsewhere = msg({ id: 'r2', parentId: 'p2', alsoChannel: true })
    const plain = msg({ id: 'm9' })
    expect(withoutThread([parent, shared, elsewhere, plain], 'p1').map((x) => x.id)).toEqual(['r2', 'm9'])
  })

  it('takes only the reply when a reply is unsent, and hands back the same list when nothing goes', () => {
    const list = [msg({ id: 'p1' }), msg({ id: 'r1', parentId: 'p1', alsoChannel: true }), msg({ id: 'r3', parentId: 'p1', alsoChannel: true })]
    expect(withoutThread(list, 'r1').map((x) => x.id)).toEqual(['p1', 'r3'])
    expect(withoutThread(list, 'nope')).toBe(list)
  })
})

describe('excerptParts', () => {
  it('splits an excerpt at each hidden spoiler', () => {
    expect(excerptParts(`a ${SPOILER_MASK} b`)).toEqual(['a ', null, ' b'])
    expect(excerptParts(`${SPOILER_MASK}${SPOILER_MASK}`)).toEqual([null, null])
    expect(excerptParts('plain')).toEqual(['plain'])
    expect(excerptParts('')).toEqual([])
  })
})


describe('viewer reply excerpts (#522)', () => {
  it('resolves late translations at render time, using the source version and Show original policy', () => {
    const source = msg({ body: '明日から始めます', lang: 'ja' })
    const quote = quoteOf(source)
    expect(displayedQuote(quote, source.channel, undefined, () => source.body).excerpt).toBe(source.body)
    expect(displayedQuote(quote, source.channel, undefined, () => 'Starts tomorrow').excerpt).toBe('Starts tomorrow')
    expect(quote.excerpt).toBe(source.body)
    expect(replySources([msg({ id: 'reply', replyTo: quote })])[1].body).toBe(source.body)
    expect(displayedQuote(quote, 'b:elsewhere', undefined, () => 'private').excerpt).toBe(quote.excerpt)
  })
  it('uses the current source for edits and deletion, never a kept translation after unsend', () => {
    const quote = quoteOf(msg())
    expect(displayedQuote(quote, 'b:cafe', msg({ body: 'edited' }), m => m.body).excerpt).toBe('edited')
    expect(displayedQuote(quote, 'b:cafe', msg({ deleted: true }), () => 'private').deleted).toBe(true)
    expect(refreshQuotes([msg({ id: 'reply', threadParent: quote })], msg({ deleted: true }))[0].threadParent?.deleted).toBe(true)
  })
  it('falls back to masked original if a translator drops spoiler marks; preserves files and excerpt bounds', () => {
    const source = msg({ body: '秘密 ||1234||' })
    expect(displayedQuote(quoteOf(source), source.channel, source, () => 'secret 1234').excerpt).toBe('秘密 ████')
    expect(displayedQuote(quoteOf(msg()), 'b:cafe', msg(), () => '😀'.repeat(150)).excerpt).toBe('😀'.repeat(119) + '…')
    const file = msg({ body: '', files: [{ id: 'f', name: 'plan.pdf' } as any] })
    expect(displayedQuote(quoteOf(file), file.channel, file, () => '').excerpt).toBe('📎 plan.pdf')
  })
})


describe('authoritative reference refresh ordering', () => {
  it('keeps pending reads independent of the accumulated event map', () => {
    const reads = new ReferenceReads()
    for (const id of ['first', 'second']) reads.receive(msg({ id }))
    expect(Object.values(reads.begin())).toEqual([expect.any(Number), expect.any(Number)])
  })
  it('protects edits only from reads already pending when the event arrives', () => {
    const reads = new ReferenceReads()
    const source = msg({ body: 'original' })
    const reply = (quoted: ChannelMessage) => msg({ id: 'reply', replyTo: quoteOf(quoted) })
    reads.begin() // A dropped read never applies.
    const older = reads.begin()
    reads.receive({ ...source, body: 'live edit' })
    const newer = reads.begin()

    reads.apply(older, [reply(source)])
    const key = `${source.channel}:${source.id}`
    expect(reads.sources.get(key)?.body).toBe('live edit')
    reads.apply(newer, [reply({ ...source, body: 'server edit' })])
    expect(reads.sources.get(key)?.body).toBe('server edit')
  })
  it('replaces event A with current server B after a reconnect, including unloaded wire sources', () => {
    const a = msg({ body: 'A' })
    const b = msg({ body: 'B' })
    const reads = new ReferenceReads()
    reads.receive(a)
    const before = reads.begin()
    const reply = msg({ id: 'reply', replyTo: quoteOf(b) })
    reads.apply(before, [reply])
    expect(displayedQuote(quoteOf(a), a.channel, reads.sources.get(`${a.channel}:${a.id}`), m => m.body).excerpt).toBe('B')
  })
  it('never lets a late fetch of A override live B received during that fetch', () => {
    const a = msg({ body: 'A' })
    const b = msg({ body: 'B' })
    const reads = new ReferenceReads()
    reads.receive(a)
    const before = reads.begin()
    reads.receive(b)
    reads.apply(before, [a])
    expect(reads.sources.get(`${a.channel}:${a.id}`)).toBe(b)
  })
  it.each([false, true])('newer read B wins either completion order when an initial event exists=%s', initialEvent => {
    for (const reverse of [false, true]) {
      const a = msg({ body: 'A' })
      const b = msg({ body: 'B' })
      const reads = new ReferenceReads()
      if (initialEvent) reads.receive(a)
      const pageRead = reads.begin()
      const sourceRead = reads.begin()
      if (reverse) { reads.apply(sourceRead, [b]); reads.apply(pageRead, [a]) }
      else { reads.apply(pageRead, [{ ...a }]); reads.apply(sourceRead, [b]) }
      expect(reads.sources.get(`${a.channel}:${a.id}`)?.body).toBe('B')
    }
  })
  it.each([false, true])('an event during overlapping reads wins both completion orders; reverse=%s', reverse => {
    const a = msg({ body: 'A' })
    const reads = new ReferenceReads()
    reads.receive(a)
    const first = reads.begin()
    const second = reads.begin()
    const live = msg({ body: 'Live C' })
    reads.receive(live)
    for (const ticket of reverse ? [second, first] : [first, second]) reads.apply(ticket, [a])
    expect(reads.sources.get(`${a.channel}:${a.id}`)).toBe(live)
  })
  it('keeps live deletion authoritative, and marks a directly revalidated missing source deleted', () => {
    const source = msg()
    const key = `${source.channel}:${source.id}`
    const gone = missingReplySource(source.id, source.channel)
    const reads = new ReferenceReads()
    reads.receive(gone)
    reads.apply(reads.begin(), [source])
    expect(reads.sources.get(key)?.deleted).toBe(true)
    reads.receive(source)
    expect(reads.sources.get(key)?.deleted).toBe(true)
    reads.reset()
    reads.receive(source)
    reads.apply(reads.begin(), [gone])
    expect(displayedQuote(quoteOf(source), source.channel, reads.sources.get(key), () => 'cached private').deleted).toBe(true)
  })
  it('does not infer deletion from a paginated absence; a current deleted wire quote does revoke it', () => {
    const source = msg()
    const key = `${source.channel}:${source.id}`
    const reads = new ReferenceReads()
    reads.receive(source)
    reads.apply(reads.begin(), [])
    expect(reads.sources.get(key)).toBe(source)
    const older = reads.begin()
    const reply = msg({ id: 'reply', replyTo: quoteOf({ ...source, deleted: true }) })
    reads.apply(reads.begin(), [reply])
    expect(reads.protectHistory(older, [source])[0].deleted).toBe(true)
    expect(reads.sources.get(key)?.deleted).toBe(true)
  })
  it('a confirmed tombstone wins even when a newer-started read returned the last live version first', () => {
    const source = msg()
    const reads = new ReferenceReads()
    const olderRead = reads.begin()
    const newerRead = reads.begin()
    reads.apply(newerRead, [source])
    reads.apply(olderRead, [missingReplySource(source.id, source.channel)])
    expect(reads.sources.get(`${source.channel}:${source.id}`)?.deleted).toBe(true)
  })
  it('a previous identity read cannot populate the replacement identity map', () => {
    const reads = new ReferenceReads()
    const previous = reads.begin()
    reads.reset()
    reads.apply(previous, [msg()])
    expect(reads.sources.size).toBe(0)
  })
})

it('restores authorized quotes without reviving deleted or pre-denial sources', () => {
  const reads = new ReferenceReads()
  const row = msg()
  const deleted = msg({ id: 'deleted', deleted: true })
  reads.apply(reads.begin(), [row, deleted])
  const stale = reads.begin()
  reads.deny(row.channel)
  reads.receive(msg({ body: 'late edit' }))
  reads.apply(stale, [row])
  expect(reads.sources.get('b:cafe:m1')?.deleted).toBe(true)
  reads.apply(reads.begin(), [row, msg({ id: deleted.id })])
  expect(reads.sources.get('b:cafe:m1')).toEqual(row)
  expect(reads.sources.get('b:cafe:deleted')?.deleted).toBe(true)
})

it('keeps surviving replies accessible and distinguishes source denial from deletion', () => {
  const reads = new ReferenceReads()
  const row = msg()
  const older = reads.begin()
  reads.apply(reads.begin(), [reads.hiddenSource(row.id, row.channel)])
  expect(reads.protectHistory(older, [row])[0].deleted).toBe(true)
  expect(reads.protectHistory(reads.begin(), [row])).toEqual([row])
  reads.apply(reads.begin(), [missingReplySource(row.id, row.channel)])
  const kept = msg({ deleted: true, body: '', replyCount: 2 })
  expect(reads.protectHistory(reads.begin(), [kept])).toEqual([kept])
  expect(reads.protectHistory(reads.begin(), [row])[0].deleted).toBe(true)
})
