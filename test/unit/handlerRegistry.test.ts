import { describe, expect, it } from 'vitest';
import { createHandlerRegistry } from '../../src/application/handlers/createHandlerRegistry';
import { RoutedHandler } from '../../src/application/handlers/RoutedHandler';
import { StatusHandler } from '../../src/application/handlers/StatusHandler';
import { UsageHandler } from '../../src/application/handlers/UsageHandler';
import { InMemoryHandoffRepository } from '../fakes/InMemoryHandoffRepository';
import { InMemoryMessageEventRepository } from '../fakes/InMemoryMessageEventRepository';
import { InMemoryModelUsageRepository } from '../fakes/InMemoryModelUsageRepository';
import { InMemoryStatusEventRepository } from '../fakes/InMemoryStatusEventRepository';

describe('createHandlerRegistry', () => {
  it('registers message.routed, message.reply, message.status, model.usage and session.feedback and handoff.* (all v1), keyed type@schemaVersion', () => {
    const registry = createHandlerRegistry({
      messageEvents: new InMemoryMessageEventRepository(),
      statusEvents: new InMemoryStatusEventRepository(),
      usageEvents: new InMemoryModelUsageRepository(),
      handoffEvents: new InMemoryHandoffRepository(),
      now: () => new Date(),
    });
    expect(Object.keys(registry)).toEqual(['message.routed@1', 'message.reply@1', 'message.status@1', 'model.usage@1', 'session.feedback@1',
      'handoff.requested@1', 'handoff.rejected@1', 'handoff.assigned@1', 'handoff.first_response@1',
      'handoff.transferred@1', 'handoff.closed@1', 'handoff.expired@1', 'handoff.message@1']);
    expect(registry['message.routed@1']).toBeInstanceOf(RoutedHandler);
    expect(registry['message.status@1']).toBeInstanceOf(StatusHandler);
    expect(registry['model.usage@1']).toBeInstanceOf(UsageHandler);
  });
});
