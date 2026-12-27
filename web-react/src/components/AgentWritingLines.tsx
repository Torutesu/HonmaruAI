import { useSyncExternalStore } from 'react'
import { agentProgressLabel, type AgentProgress } from '../utils/agentProgress'
import { useT } from '../utils/i18n'
import { AgentAvatar } from './AgentAvatar'

interface AgentWriting {
  id: string
  name: string
  emoji?: string | null
  avatarUrl?: string | null
  parentId: string | null
  activity?: AgentProgress
}

interface Entry extends AgentWriting {
  expiry: ReturnType<typeof setTimeout>
}

const EMPTY: readonly Entry[] = []

// One store per ClassicList. Progress can change without rendering either message log.
export function createAgentWritingStore() {
  const rooms = new Map<string, readonly Entry[]>()
  const listeners = new Set<() => void>()
  const read = (channel: string) => rooms.get(channel) ?? EMPTY
  const publish = (channel: string, entries: readonly Entry[]) => {
    if (entries.length) rooms.set(channel, entries)
    else rooms.delete(channel)
    for (const listener of listeners) listener()
  }
  const remove = (channel: string, id?: string | null) => {
    const entries = read(channel)
    const entry = entries.find((item) => item.id === id)
    if (!entry) return
    clearTimeout(entry.expiry)
    publish(channel, entries.filter((item) => item !== entry))
  }

  return {
    read,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    set(channel: string, agent: AgentWriting) {
      const entries = read(channel)
      const previous = entries.find((item) => item.id === agent.id)
      if (previous) clearTimeout(previous.expiry)
      // A missing completion leaves the line visible for two minutes after the last update.
      const expiry = setTimeout(() => remove(channel, agent.id), 120_000)
      publish(channel, [...entries.filter((item) => item !== previous), { ...agent, expiry }])
    },
    remove,
    reset() {
      for (const entries of rooms.values()) {
        for (const entry of entries) clearTimeout(entry.expiry)
      }
      rooms.clear()
    },
  }
}

interface Props {
  store: ReturnType<typeof createAgentWritingStore>
  channel: string
  parentId?: string
  except?: string | null
}

export function AgentWritingLines({ store, channel, parentId, except }: Props) {
  const t = useT()
  const entries = useSyncExternalStore(store.subscribe, () => store.read(channel))
  const visible = entries.filter((entry) => parentId ? entry.parentId === parentId : !except || entry.parentId !== except)
  if (!visible.length) return null

  return (
    <div className="slk-typing slk-agent-typing" role="status" aria-live="polite">
      {visible.map((agent) => {
        const label = agentProgressLabel(agent.activity, agent.name)
        const steps = agent.activity?.kind === 'plan' ? agent.activity.steps : undefined
        return (
          <div key={agent.id} className="slk-agent-writing" data-agent-writing={agent.id}>
            <span className="slk-dots" aria-hidden="true"><i /><i /><i /></span>
            <AgentAvatar agent={agent} /> {t(label.key, label.values)}
            {steps && steps.length > 0 && (
              <ol className="slk-agent-plan">
                {steps.map((step, index) => (
                  <li key={`${index}:${step.title}`} className={step.status}>
                    <span aria-hidden="true">{step.status === 'completed' ? '✓' : step.status === 'in_progress' ? '›' : '·'}</span>{step.title}
                  </li>
                ))}
              </ol>
            )}
          </div>
        )
      })}
    </div>
  )
}
