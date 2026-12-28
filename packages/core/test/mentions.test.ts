import { describe, it, expect } from 'vitest'
import { mentionQuery, matchMembers, insertMention, mentionedRefs, splitMentions, mentionKind, mentionTarget, mentionSegments, mentionsEveryone, broadcastOf, createMentionResolver } from '../src/mentions'

const team = [
  { ref: 'r1', name: 'Toru Bando' },
  { ref: 'r2', name: 'Mika Sato', aliases: ['美香'] },
  { ref: 'r3', name: 'Kenji' },
]

describe('mentions', () => {
  it('knows when the caret is inside an @', () => {
    expect(mentionQuery('ask @Mi', 7)).toEqual({ start: 4, query: 'Mi' })
    expect(mentionQuery('ask @Mika to', 12)).toBeNull()
    expect(mentionQuery('mail toru@x.jp', 14)).toBeNull()
    expect(mentionQuery('@', 1)).toEqual({ start: 0, query: '' })
  })

  it('offers the team, best match first', () => {
    expect(matchMembers(team, 'mi').map((m) => m.ref)).toEqual(['r2'])
    expect(matchMembers(team, 'sato').map((m) => m.ref)).toEqual(['r2'])
    expect(matchMembers(team, '美').map((m) => m.ref)).toEqual(['r2'])
    expect(matchMembers(team, '').map((m) => m.ref)).toEqual(['r3', 'r2', 'r1'])
    expect(matchMembers(team, 'zzz')).toEqual([])
  })

  it('writes the whole name when another teammate answers to the same first name', () => {
    const two = [{ ref: 'k1', name: 'Kenji Sato' }, { ref: 'k2', name: 'Kenji Mori' }, { ref: 'a', name: 'Aki' }]
    expect(insertMention('ask @ke', 7, two[1], two).text).toBe('ask @KenjiMori ')
    expect(insertMention('ask @ak', 7, two[2], two).text).toBe('ask @Aki ')
    // What it wrote reaches that one person, not the first Kenji.
    expect(mentionedRefs('@KenjiMori please', two)).toEqual(['k2'])
  })

  it('puts the name in and moves the caret past it', () => {
    expect(insertMention('ask @Mi please', 7, team[1])).toEqual({ text: 'ask @Mika  please', caret: 10 })
  })

  it('reads the refs of whoever was named, by first name, full name or alias', () => {
    expect(mentionedRefs('@Mika and @Toru: look. @美香 too, @nobody not', team)).toEqual(['r2', 'r1'])
    expect(mentionedRefs('nothing here', team)).toEqual([])
  })

  it('hears @channel, @all and @here as everyone — with ＠, and after Japanese words', () => {
    for (const text of ['@channel 見て', '@all', '＠all 確認', '確認お願いします@channel', '@allの皆さん', '@here']) expect(mentionsEveryone(text)).toBe(true)
    for (const text of ['@alliance', '@channels', 'toru@all.jp', 'https://youtube.com/@channel', '@Mika']) expect(mentionsEveryone(text)).toBe(false)
    expect(broadcastOf('@all')).toBe('channel')
    expect(broadcastOf('＠here')).toBe('here')
    expect(mentionKind('@all', team)).toBe('group')
    // A decision is still asked of the people named, not everyone.
    expect(mentionedRefs('@channel please decide', team)).toEqual([])
    expect(mentionedRefs('確認@Mika', team)).toEqual(['r2'])
  })

  it('offers @all once it is typed, and hears @everyone as everyone', () => {
    const specials = [
      { ref: '__channel', name: 'channel', handle: 'channel', special: 'channel' as const },
      { ref: '__all', name: 'all', handle: 'all', special: 'channel' as const },
    ]
    expect(matchMembers([...specials, ...team], '').map((m) => m.ref)).not.toContain('__all')
    expect(matchMembers([...specials, ...team], 'al').map((m) => m.ref)).toContain('__all')
    expect(mentionsEveryone('@everyone 見て')).toBe(true)
  })

  it('offers names after ＠ and right after Japanese words', () => {
    expect(mentionQuery('確認@Mi', 5)).toEqual({ start: 2, query: 'Mi' })
    expect(mentionQuery('＠ch', 3)).toEqual({ start: 0, query: 'ch' })
    expect(mentionQuery('mail a@b', 8)).toBeNull()
  })

  it('splits a line so each @Name can be drawn', () => {
    expect(splitMentions('hi @Mika, and @Kenji')).toEqual([
      { text: 'hi ', mention: false }, { text: '@Mika', mention: true },
      { text: ', and ', mention: false }, { text: '@Kenji', mention: true },
    ])
  })
})

describe('usernames', () => {
  const team = [
    { ref: 'r1', name: 'Mika Sato', handle: 'mikas' },
    { ref: 'r2', name: 'Kenji', handle: null },
  ]
  it('finds a person by username and writes the username', () => {
    expect(matchMembers(team, 'mik').map((m) => m.ref)).toEqual(['r1'])
    expect(insertMention('ask @mi', 7, team[0]).text).toBe('ask @mikas ')
    // No username: the first name, as before.
    expect(insertMention('ask @ke', 7, team[1]).text).toBe('ask @Kenji ')
  })
  it('reads a username back out of a sentence', () => {
    expect(mentionedRefs('@mikas approve the price', team)).toEqual(['r1'])
    expect(mentionedRefs('@Mika approve the price', team)).toEqual(['r1'])
  })
})


describe('mentionKind', () => {
  const list = [
    { ref: '__ai', name: 'AI' },
    { ref: 'm1', name: 'Mika Sato', handle: 'mika' },
    { ref: 'group:sales', name: 'Sales', handle: 'sales' },
    { ref: 'agent:a1', name: 'Hayao', handle: 'hayao' },
  ]
  it('names who a mention reaches, and nobody for a name nobody has', () => {
    expect(mentionKind('@AI', list)).toBe('ai')
    expect(mentionKind('@mika', list)).toBe('person')
    expect(mentionKind('@Mika', list)).toBe('person')
    // As the iPhone writes a name with a space: run together.
    expect(mentionKind('@MikaSato', list)).toBe('person')
    expect(mentionedRefs('@MikaSato please', list)).toEqual(['m1'])
    expect(mentionKind('@佐藤健二', [{ ref: 'k', name: '佐藤　健二' }])).toBe('person')
    expect(mentionKind('@sales', list)).toBe('group')
    expect(mentionKind('@hayaoに', list)).toBe('agent')
    expect(mentionKind('＠hayao', list)).toBe('agent')
    expect(mentionKind('@nobody', list)).toBeNull()
  })
  it('cuts a text into runs that join back exactly', () => {
    const text = '@mika and @nobody, ask @hayaoに'
    const parts = mentionSegments(text, list)
    expect(parts.map((p) => p.text).join('')).toBe(text)
    expect(parts.filter((p) => p.mention).map((p) => [p.text, p.kind])).toEqual([['@mika', 'person'], ['@nobody', null], ['@hayaoに', 'agent']])
    expect(mentionSegments('mail a@b.com', list).some((p) => p.mention)).toBe(false)
  })
  it('cuts the same runs with a reusable resolver and follows roster changes', () => {
    const text = 'mail a@b.com, ＠ＭＩＫＡへ, @missing, @AI, @hayaoに, @sales, @here\n'
    const duplicate = { ref: 'agent:duplicate', name: 'Mika' }
    const original = [...list, duplicate]
    const reordered = [duplicate, ...list]
    const removed = list.filter((member) => member.handle !== 'mika')
    for (const roster of [original, reordered, removed, []]) {
      expect(mentionSegments(text, createMentionResolver(roster))).toEqual(mentionSegments(text, roster))
    }
  })
  it('finds the entry a mention names, so its profile can be opened', () => {
    expect(mentionTarget('@MikaSato', list)?.ref).toBe('m1')
    expect(mentionTarget('＠mikaに', list)?.ref).toBe('m1')
    expect(mentionTarget('@sales', list)?.ref).toBe('group:sales')
    expect(mentionTarget('@nobody', list)).toBeNull()
    expect(mentionTarget('@channel', [...list, { ref: 'c', name: 'channel' }])).toBeNull()
  })
})

describe('createMentionResolver', () => {
  it('keeps exact matches, first roster hits and reserved mentions in their original order', () => {
    const first = { ref: 'first', name: 'Mika Sato', aliases: ['Ｍｉｋａ', '美香'] }
    const second = { ref: 'second', name: 'Second', handle: 'mika', aliases: ['mikaに', 'all', 'AI'] }
    const group = { ref: 'group:ops', name: 'Operations', handle: 'ops' }
    const agent = { ref: 'agent:1', name: 'Hayao Miyazaki', handle: 'hayao' }
    const resolve = createMentionResolver([first, second, group, agent])

    expect(resolve('@ＭＩＫＡ')).toEqual({ kind: 'person', target: first })
    expect(resolve('@mikaに')).toEqual({ kind: 'person', target: second })
    expect(resolve('＠美香へ')).toEqual({ kind: 'person', target: first })
    expect(resolve('@MikaSato')).toEqual({ kind: 'person', target: first })
    expect(resolve('@allに')).toEqual({ kind: 'group' })
    expect(resolve('@ＡＩへ')).toEqual({ kind: 'ai' })
    expect(resolve('@ops')).toEqual({ kind: 'group', target: group })
    expect(resolve('@hayaoへ')).toEqual({ kind: 'agent', target: agent })
    expect(resolve('@missing')).toBeNull()
  })

  it('reads roster names at most once per snapshot and uses the new roster after replacement', () => {
    let aliasReads = 0
    const oldMember = { ref: 'old', name: 'Former', get aliases() { aliasReads++; return ['shared'] } }
    const resolve = createMentionResolver([oldMember])

    expect(resolve('@here')).toEqual({ kind: 'group' })
    expect(aliasReads).toBe(0)
    expect(resolve('@missing')).toBeNull()
    expect(resolve('@shared')?.target).toBe(oldMember)
    expect(resolve('＠sharedへ')?.target).toBe(oldMember)
    expect(aliasReads).toBe(1)

    const newMember = { ref: 'new', name: 'Current', aliases: ['shared'] }
    const refreshed = createMentionResolver([newMember])
    expect(refreshed('@shared')?.target).toBe(newMember)
    expect(refreshed('@Former')).toBeNull()
  })
})

describe('the "@" list, as Slack orders it', () => {
  const list = [
    { ref: 'out', name: 'Ryan Haraki', outside: true },
    { ref: 'agent:1', name: 'jack', handle: 'jack', agent: true },
    { ref: 'p1', name: 'Gota Wazumi' },
    { ref: '__agents', name: 'agents', handle: 'agents', special: 'agents' as const, handles: ['ando', 'jack'] },
    { ref: '__here', name: 'here', handle: 'here', special: 'here' as const },
  ]
  it('puts @here and @agents first, then people here, then agents, then people outside', () => {
    expect(matchMembers(list, '').map((m) => m.ref)).toEqual(['__agents', '__here', 'p1', 'agent:1', 'out'])
  })
  it('writes out every agent for @agents', () => {
    expect(insertMention('@ag', 3, list[3]).text).toBe('@ando @jack ')
    expect(insertMention('hi @he', 6, list[4]).text).toBe('hi @here ')
  })
})
