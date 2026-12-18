import { describe, expect, it, vi } from 'vitest';
import {
  FEEDBACK_SOURCES_KEY,
  FEEDBACK_SOURCES_TTL_SECONDS,
  FeedbackSourcesPublisher,
} from '../../src/infrastructure/feedback/FeedbackSourcesPublisher';
import { InMemoryMedioRepository } from '../fakes/InMemoryMedioRepository';

describe('FeedbackSourcesPublisher', () => {
  it('publishes the source keys of the medios with feedback on, per channel, with a TTL', async () => {
    const medios = new InMemoryMedioRepository();
    await medios.create({ name: 'A', channel: 'whatsapp', sourceKey: '111111', tags: [], feedbackEnabled: true });
    await medios.create({ name: 'B', channel: 'whatsapp', sourceKey: '222222', tags: [] });
    await medios.create({ name: 'C', channel: 'web', sourceKey: 'widget-a', tags: [], feedbackEnabled: true });
    const set = vi.fn(async () => 'OK');
    await new FeedbackSourcesPublisher(medios, { set }).publish();
    expect(set).toHaveBeenCalledWith(
      FEEDBACK_SOURCES_KEY,
      JSON.stringify({ whatsapp: ['111111'], web: ['widget-a'] }),
      'EX',
      FEEDBACK_SOURCES_TTL_SECONDS
    );
  });

  it('never throws when Redis or the database fails', async () => {
    const set = vi.fn(async () => {
      throw new Error('redis down');
    });
    await expect(new FeedbackSourcesPublisher(new InMemoryMedioRepository(), { set }).publish()).resolves.toBeUndefined();
  });
});
