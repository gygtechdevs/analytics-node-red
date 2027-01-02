import type { HandoffRepository } from '../../domain/repositories/HandoffRepository';
import type { MessageEventRepository } from '../../domain/repositories/MessageEventRepository';
import type { ModelUsageRepository } from '../../domain/repositories/ModelUsageRepository';
import type { StatusEventRepository } from '../../domain/repositories/StatusEventRepository';
import type { EventHandler } from './EventHandler';
import { FeedbackHandler } from './FeedbackHandler';
import { createHandoffHandlers } from './HandoffHandler';
import { ReplyHandler } from './ReplyHandler';
import { RoutedHandler } from './RoutedHandler';
import { StatusHandler } from './StatusHandler';
import { UsageHandler } from './UsageHandler';

export interface HandlerDeps {
  messageEvents: MessageEventRepository;
  statusEvents: StatusEventRepository;
  usageEvents: ModelUsageRepository;
  handoffEvents: HandoffRepository;
  now: () => Date;
}

/** `type@schemaVersion` to handler. New event types register here, nowhere else. */
export function createHandlerRegistry(deps: HandlerDeps): Record<string, EventHandler> {
  return {
    'message.routed@1': new RoutedHandler(deps.messageEvents, deps.now),
    'message.reply@1': new ReplyHandler(deps.messageEvents, deps.now),
    'message.status@1': new StatusHandler(deps.statusEvents, deps.now),
    'model.usage@1': new UsageHandler(deps.usageEvents, deps.now),
    'session.feedback@1': new FeedbackHandler(deps.messageEvents),
    ...createHandoffHandlers(deps.handoffEvents),
  };
}
