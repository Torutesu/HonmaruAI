import { mayReadCard } from "./access.js";

// Append-only history of what happened to a decision card.
//
// Rows are never updated or deleted: a decision, a rollback, and a deletion are
// all just events, each carrying a snapshot of the card at that moment. That is
// what makes "what did this look like before the rollback?" answerable, and why
// deleting a card does not erase its past.

export async function appendCardEvent(db, orgId, { cardId, type, action, actorUserId, note, snapshot }) {
  await db
    .prepare(
      `INSERT INTO card_events (id, org_id, card_id, type, action, actor_user_id, note, snapshot, created_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)`
    )
    .bind(
      crypto.randomUUID(),
      orgId,
      cardId,
      type,
      action || null,
      actorUserId || null,
      note || null,
      JSON.stringify(snapshot ?? null),
      new Date().toISOString()
    )
    .run();
}

function toEvent(row) {
  return {
    id: row.id,
    cardId: row.card_id,
    type: row.type,
    action: row.action,
    actorUserId: row.actor_user_id,
    note: row.note,
    snapshot: JSON.parse(row.snapshot),
    createdAt: row.created_at,
  };
}

// Ordering ties on created_at are broken by rowid: several events can land in
// the same millisecond, and a scrambled timeline is worse than a slow one.
export async function listCardEvents(db, orgId, cardId) {
  const { results } = await db
    .prepare(
      `SELECT id, card_id, type, action, actor_user_id, note, snapshot, created_at
       FROM card_events WHERE org_id = ?1 AND card_id = ?2
       ORDER BY created_at ASC, rowid ASC`
    )
    .bind(orgId, cardId)
    .all();
  return results.map(toEvent);
}

export async function listOrgEvents(db, orgId, limit = 50) {
  const { results } = await db
    .prepare(
      `SELECT id, card_id, type, action, actor_user_id, note, snapshot, created_at
       FROM card_events WHERE org_id = ?1
       ORDER BY created_at DESC, rowid DESC LIMIT ?2`
    )
    .bind(orgId, limit)
    .all();
  return results.map(toEvent);
}

/// The card each id names, as a reader is judged against it: the card as it
/// stands, or, once deleted, its newest snapshot. An id with neither is
/// left out, and so is every event about it.
export async function cardsByIdForEvents(db, orgId, cardIds) {
  const ids = [...new Set(cardIds.filter(Boolean).map(String))];
  const cards = new Map();
  if (!ids.length) return cards;
  const live = await db.prepare("SELECT card_id, data FROM cards WHERE org_id = ?1 AND card_id IN (SELECT value FROM json_each(?2))")
    .bind(orgId, JSON.stringify(ids)).all();
  for (const row of live.results || []) {
    try { cards.set(row.card_id, JSON.parse(row.data)); } catch { /* unreadable: judged by its history below */ }
  }
  const gone = ids.filter((id) => !cards.has(id));
  if (gone.length) {
    const past = await db.prepare(`SELECT card_id, snapshot FROM card_events
      WHERE org_id = ?1 AND card_id IN (SELECT value FROM json_each(?2)) AND snapshot IS NOT NULL AND snapshot != 'null'
      ORDER BY created_at DESC, rowid DESC`).bind(orgId, JSON.stringify(gone)).all();
    for (const row of past.results || []) {
      if (cards.has(row.card_id)) continue;
      try { const snap = JSON.parse(row.snapshot); if (snap && typeof snap === "object") cards.set(row.card_id, snap); } catch { /* skip */ }
    }
  }
  return cards;
}

/// Only the events about cards `access` may read (access.js mayReadCard):
/// a personal card's history is its two people's, a private room's card its
/// members'. An event whose card cannot be judged is left out.
export async function readableEvents(db, orgId, events, access) {
  const cards = await cardsByIdForEvents(db, orgId, events.map((e) => e.cardId));
  return events.filter((e) => {
    const card = cards.get(e.cardId);
    return Boolean(card) && mayReadCard(card, access);
  });
}

/// The same events with the name each actor goes by, for a timeline read by
/// people: "Created · Gota Wazumi", not the login the row keeps.
export async function withActorNames(db, events) {
  const logins = [...new Set(events.map((e) => e.actorUserId).filter(Boolean))].slice(0, 50);
  if (!logins.length) return events;
  const marks = logins.map((_, i) => `?${i + 1}`).join(", ");
  const { results } = await db.prepare(`SELECT login, name FROM users WHERE login IN (${marks})`).bind(...logins).all()
    .catch(() => ({ results: [] }));
  const named = new Map((results || []).filter((r) => r.name).map((r) => [r.login, r.name]));
  return events.map((e) => ({ ...e, actorName: named.get(e.actorUserId) || null }));
}
