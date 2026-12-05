// What to do with one item, from three hashes and (where the item carries one) two times.
//
// `synced` is the hash this plugin last left the item at in the target — the ledger's entry. It is what
// lets `latest` tell WHICH side changed for an item with no time of its own (a settings document, every
// file): a target still holding what was synced has not been touched since, so the source is the newer;
// a source still holding it has not, so the target is. Only where both moved (or nothing was ever synced)
// does `latest` fall back to `updatedAt`, and only where both carry one.

export type ConflictPolicy = 'latest' | 'source' | 'dest';

export interface Side {
  hash:  string;
  /** `updatedAt` in ms, when the item carries a parseable one. */
  time?: number | undefined;
}

export type Outcome =
  | { action: 'skip';     why: 'unchanged' }
  | { action: 'copy';     why: 'new' | 'source-changed' | 'source-newer' | 'policy' }
  | { action: 'keep';     why: 'target-changed' | 'target-newer' | 'target-deleted' | 'policy' }
  | { action: 'conflict'; why: 'both-changed' | 'deleted-and-changed' };

export function decide(source: Side, target: Side | undefined, synced: string | undefined, policy: ConflictPolicy): Outcome {
  if (target === undefined) {
    if (synced === undefined) return { action: 'copy', why: 'new' };
    // It was synced once and the target no longer has it: someone deleted it there.
    switch (policy) {
      case 'source': return { action: 'copy', why: 'policy' };
      case 'dest':   return { action: 'keep', why: 'policy' };
      case 'latest':
        // A deletion carries no time, so an edit since the sync cannot be ordered against it.
        return source.hash === synced
          ? { action: 'keep', why: 'target-deleted' }
          : { action: 'conflict', why: 'deleted-and-changed' };
    }
  }
  if (source.hash === target.hash) return { action: 'skip', why: 'unchanged' };
  switch (policy) {
    case 'source': return { action: 'copy', why: 'policy' };
    case 'dest':   return { action: 'keep', why: 'policy' };
    case 'latest': {
      if (synced !== undefined) {
        if (target.hash === synced) return { action: 'copy', why: 'source-changed' };
        if (source.hash === synced) return { action: 'keep', why: 'target-changed' };
      }
      if (source.time !== undefined && target.time !== undefined && source.time !== target.time) {
        return source.time > target.time ? { action: 'copy', why: 'source-newer' } : { action: 'keep', why: 'target-newer' };
      }
      return { action: 'conflict', why: 'both-changed' };
    }
  }
}

export type DeletionOutcome =
  | { action: 'delete';   why: 'source-deleted' | 'policy' }
  | { action: 'keep';     why: 'policy' }
  | { action: 'conflict'; why: 'changed-and-deleted' };

/**
 * An item synced once, gone from the source since, and still in the target. The mirror of a deletion in
 * the target: under `latest` it goes only if the target has not changed it since, because a deletion
 * carries no time to order against an edit.
 */
export function decideDeletion(target: string, synced: string, policy: ConflictPolicy): DeletionOutcome {
  switch (policy) {
    case 'source': return { action: 'delete', why: 'policy' };
    case 'dest':   return { action: 'keep', why: 'policy' };
    case 'latest':
      return target === synced
        ? { action: 'delete', why: 'source-deleted' }
        : { action: 'conflict', why: 'changed-and-deleted' };
  }
}

/**
 * The ledger entry an outcome leaves behind. Only a write, or finding the two already equal, says what
 * the item was synced AT. Keeping the target must leave the entry alone: recording the target's hash
 * there would make the next run read "target untouched since sync, so the source is newer" and overwrite
 * the very edit it just chose to keep.
 */
export function syncedAfter(outcome: Outcome, source: Side, synced: string | undefined): string | undefined {
  return outcome.action === 'copy' || outcome.action === 'skip' ? source.hash : synced;
}

export function timeOf(doc: unknown): number | undefined {
  const at = (doc as { updatedAt?: unknown } | null)?.updatedAt;
  if (typeof at !== 'string') return undefined;
  const ms = Date.parse(at);
  return Number.isNaN(ms) ? undefined : ms;
}
