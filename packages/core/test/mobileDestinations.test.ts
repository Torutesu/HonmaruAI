import assert from 'node:assert/strict'
import { test } from 'vitest'
import { destinations, type Directory } from '../../../apps/mobile/src/lib/chat'

test('destination labels use the first member match and reflect directory name changes', () => {
  const directory: Directory = {
    members: [
      { ref: 'me', name: 'Me', mine: true },
      { ref: 'duplicate', name: 'First', mine: false },
      { ref: 'duplicate', name: 'Later', mine: false },
      { ref: 'blank', name: '', mine: false },
      { ref: 'blank', name: 'Ignored', mine: false },
    ],
    groups: [
      { view: 'dm:group', refs: ['missing', 'duplicate', 'me', 'blank'] },
      { view: 'dm:unknown', refs: ['missing', 'blank'] },
    ],
    activity: [],
    reads: {},
  }
  const rooms = [{ slug: 'general', name: 'General' }]
  assert.deepEqual(destinations(rooms, directory), [
    { channel: 'b:general', name: '# General' },
    { channel: 'dm:duplicate', name: 'First' },
    { channel: 'dm:duplicate', name: 'Later' },
    { channel: 'dm:blank', name: '' },
    { channel: 'dm:blank', name: 'Ignored' },
    { channel: 'dm:group', name: 'First, Me' },
    { channel: 'dm:unknown', name: 'Group' },
  ])

  directory.members[1].name = 'Renamed'
  assert.deepEqual(destinations(rooms, directory).slice(-2), [
    { channel: 'dm:group', name: 'Renamed, Me' },
    { channel: 'dm:unknown', name: 'Group' },
  ])
})

test('forward group labels avoid rescanning the member directory for each participant', () => {
  let refReads = 0
  const memberCount = 5000
  const groupCount = 300
  const directory: Directory = {
    members: Array.from({ length: memberCount }, (_, index) => ({
      get ref() { refReads++; return 'person-' + index },
      name: 'Person ' + index,
      mine: index === 0,
    })),
    groups: Array.from({ length: groupCount }, (_, index) => ({
      view: 'dm:group-' + index,
      refs: ['person-4999', 'missing', 'person-0'],
    })),
    activity: [],
    reads: {},
  }

  const groups = destinations([], directory).slice(-groupCount)
  assert.deepEqual(groups, directory.groups.map(({ view }) => ({
    channel: view,
    name: 'Person 4999, Person 0',
  })))
  assert.ok(refReads <= 2 * memberCount, `Read ${refReads} member references for ${memberCount} members`)
})
