import type { IStreamBus } from '../ports/IStreamBus';
import type { IngestBatchUseCase } from '../use-cases/IngestBatchUseCase';
import { StreamConsumer } from './StreamConsumer';
import { ANALYTICS_DLQ_STREAM, ANALYTICS_INGEST_GROUP, ANALYTICS_STREAM } from './streamNames';

/** A failing entry is retried this many deliveries before the consumer dead-letters it. */
export const MAX_DELIVERIES = 50;

export interface IngestConsumerDeps {
  bus: IStreamBus;
  useCase: IngestBatchUseCase;
  consumer: string;
  /** Group creation id (ANALYTICS_GROUP_START_ID): prod uses the stream id at T0. */
  groupStartId?: string;
}

export function createIngestConsumer(deps: IngestConsumerDeps): StreamConsumer {
  return new StreamConsumer({
    bus: deps.bus,
    stream: ANALYTICS_STREAM,
    group: ANALYTICS_INGEST_GROUP,
    consumer: deps.consumer,
    handle: (entries) => deps.useCase.handle(entries),
    deadLetterStream: ANALYTICS_DLQ_STREAM,
    maxDeliveries: MAX_DELIVERIES,
    batchSize: 50,
    ...(deps.groupStartId ? { groupStartId: deps.groupStartId } : {}),
    idleDelayMs: 200,
  });
}
