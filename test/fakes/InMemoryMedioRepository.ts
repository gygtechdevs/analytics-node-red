import {
  MedioConflictError,
  type Medio,
  type MedioInput,
  type MedioRepository,
} from '../../src/domain/repositories/MedioRepository';

/** In-memory repository with the same uniqueness rules as migration 008. */
export class InMemoryMedioRepository implements MedioRepository {
  private readonly rows = new Map<string, Medio>();
  private nextId = 1;

  find(channel: string, sourceKey: string | null): Medio | null {
    return [...this.rows.values()].find((m) => m.channel === channel && m.sourceKey === sourceKey) ?? null;
  }

  private assertFree(input: MedioInput, ownId: string | null): void {
    for (const m of this.rows.values()) {
      if (m.id === ownId) continue;
      const sameSource = m.channel === input.channel && m.sourceKey === input.sourceKey;
      if (sameSource || m.name.toLowerCase() === input.name.toLowerCase()) throw new MedioConflictError();
    }
  }

  async list(): Promise<Medio[]> {
    return [...this.rows.values()].sort((a, b) => (a.name.toLowerCase() < b.name.toLowerCase() ? -1 : 1));
  }

  async create(input: MedioInput): Promise<Medio> {
    this.assertFree(input, null);
    const medio = { id: String(this.nextId++), ...input, feedbackEnabled: input.feedbackEnabled ?? false };
    this.rows.set(medio.id, medio);
    return medio;
  }

  async update(id: string, input: MedioInput): Promise<Medio | null> {
    const current = this.rows.get(id);
    if (!current) return null;
    this.assertFree(input, id);
    const medio = { id, ...input, feedbackEnabled: input.feedbackEnabled ?? current.feedbackEnabled };
    this.rows.set(id, medio);
    return medio;
  }

  async delete(id: string): Promise<boolean> {
    return this.rows.delete(id);
  }
}
