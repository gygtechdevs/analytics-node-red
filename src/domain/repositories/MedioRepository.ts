/** What an admin edits. `sourceKey` is the stable id events carry, see migration 008. */
export interface MedioInput {
  name: string;
  channel: string;
  sourceKey: string;
  /** The "condiciones" every event of this medio inherits. */
  tags: string[];
  /** Opt-in for end-of-session feedback. Absent = off on create, unchanged on update. */
  feedbackEnabled?: boolean | undefined;
}

export interface Medio extends MedioInput {
  id: string;
  feedbackEnabled: boolean;
}

/** The name, or the (channel, sourceKey) pair, already belongs to another medio. */
export class MedioConflictError extends Error {
  constructor() {
    super('a medio with that name or source already exists');
    this.name = 'MedioConflictError';
  }
}

export interface MedioRepository {
  /** Ordered by name. */
  list(): Promise<Medio[]>;
  /** Throws MedioConflictError. */
  create(input: MedioInput): Promise<Medio>;
  /** Null = no such medio. Throws MedioConflictError. */
  update(id: string, input: MedioInput): Promise<Medio | null>;
  /** False = no such medio. */
  delete(id: string): Promise<boolean>;
}
