import { ApplicationError } from '../errors/ApplicationError';
import {
  MedioConflictError,
  type Medio,
  type MedioInput,
  type MedioRepository,
} from '../../domain/repositories/MedioRepository';
import { isValidSourceKey } from '../../domain/sourceKey';

const CHANNELS: readonly string[] = ['whatsapp', 'web'];
const MAX_NAME_LENGTH = 80;
const MAX_TAGS = 10;
export const MAX_TAG_LENGTH = 40;
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;

/** bigint ids, kept as strings; 18 digits always fit. */
export const MEDIO_ID = /^[1-9]\d{0,17}$/;

function parseInput(body: unknown): MedioInput {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw new ApplicationError('A JSON object body is required', 400);
  }
  const { name, channel, sourceKey, tags = [], feedbackEnabled } = body as Record<string, unknown>;
  if (feedbackEnabled !== undefined && typeof feedbackEnabled !== 'boolean') {
    throw new ApplicationError('feedbackEnabled must be a boolean', 400);
  }
  const trimmedName = typeof name === 'string' ? name.trim() : '';
  if (trimmedName === '' || trimmedName.length > MAX_NAME_LENGTH || CONTROL_CHARACTERS.test(trimmedName)) {
    throw new ApplicationError(`name must be a string of 1-${MAX_NAME_LENGTH} characters`, 400);
  }
  if (typeof channel !== 'string' || !CHANNELS.includes(channel)) {
    throw new ApplicationError(`channel must be one of ${CHANNELS.join(', ')}`, 400);
  }
  if (!isValidSourceKey(channel, sourceKey)) {
    throw new ApplicationError(
      channel === 'whatsapp'
        ? 'sourceKey must be the numeric id of the WhatsApp business number (5-32 digits)'
        : 'sourceKey must be a widget id of 1-128 letters, digits or . _ : - with at least one letter',
      400,
    );
  }
  if (!Array.isArray(tags)) throw new ApplicationError('tags must be an array of strings', 400);
  const clean = tags.map((tag) => (typeof tag === 'string' ? tag.trim() : ''));
  if (clean.some((tag) => tag === '' || tag.length > MAX_TAG_LENGTH || CONTROL_CHARACTERS.test(tag))) {
    throw new ApplicationError(`each tag must be a string of 1-${MAX_TAG_LENGTH} characters`, 400);
  }
  const unique = [...new Set(clean)].sort();
  if (unique.length > MAX_TAGS) throw new ApplicationError(`a medio takes up to ${MAX_TAGS} tags`, 400);
  return { name: trimmedName, channel, sourceKey, tags: unique, feedbackEnabled };
}

function parseId(id: unknown): string {
  if (typeof id !== 'string' || !MEDIO_ID.test(id)) throw new ApplicationError('id is invalid', 400);
  return id;
}

async function mapConflict<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof MedioConflictError) throw new ApplicationError(error.message, 409);
    throw error;
  }
}

/** Administration of medios (ADMIN only; the permission is enforced by the routes). */
export class MediosUseCases {
  constructor(
    private readonly repository: MedioRepository,
    /** Called after a medio was created, updated or deleted. */
    private readonly onChanged: () => void = () => undefined,
  ) {}

  list(): Promise<Medio[]> {
    return this.repository.list();
  }

  async create(body: unknown): Promise<Medio> {
    const input = parseInput(body);
    const medio = await mapConflict(() => this.repository.create(input));
    this.onChanged();
    return medio;
  }

  async update(id: unknown, body: unknown): Promise<Medio> {
    const medioId = parseId(id);
    const input = parseInput(body);
    const medio = await mapConflict(() => this.repository.update(medioId, input));
    if (!medio) throw new ApplicationError('medio not found', 404);
    this.onChanged();
    return medio;
  }

  async delete(id: unknown): Promise<void> {
    if (!(await this.repository.delete(parseId(id)))) throw new ApplicationError('medio not found', 404);
    this.onChanged();
  }
}
