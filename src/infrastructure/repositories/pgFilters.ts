import { UNASSIGNED_MEDIO } from '../../domain/repositories/MessageEventRepository';
import { HANDOFF_SOURCE_LOOKBACK_MS, SESSION_INACTIVITY_MS } from '../../domain/sessions';

/** Predicate over the LEFT JOINed `medios m`: optional medio (id or `unassigned`) and tag. */
export const medioFilter = (medio: string, condicion: string): string =>
  `(${medio}::text IS NULL OR (${medio} = '${UNASSIGNED_MEDIO}' AND m.id IS NULL) OR m.id::text = ${medio})
   AND (${condicion}::text IS NULL OR ${condicion} = ANY(m.tags))`;

/**
 * Source key of a handoff row (`alias` has channel, source_key, conversation_id, occurred_at): its
 * own, or else the one of the latest bot message of the conversation around that instant.
 */
export const handoffSourceKey = (alias: string): string =>
  `coalesce(${alias}.source_key, (
     SELECT me.source_key
       FROM message_events me
      WHERE me.conversation_id = ${alias}.conversation_id
        AND me.channel = ${alias}.channel
        AND NOT me.anonymous
        AND me.source_key IS NOT NULL
        AND me.occurred_at < ${alias}.occurred_at + make_interval(secs => ${SESSION_INACTIVITY_MS / 1000})
        AND me.occurred_at > ${alias}.occurred_at - make_interval(secs => ${HANDOFF_SOURCE_LOOKBACK_MS / 1000})
      ORDER BY me.occurred_at DESC, me.id DESC
      LIMIT 1))`;
