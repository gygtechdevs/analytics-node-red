export const ANALYTICS_STREAM = 'analytics:events';
export const ANALYTICS_INGEST_GROUP = 'analytics-ingest';
export const DLQ_SUFFIX = ':dlq';
/** Dead letters of this service; the gateway queue catalog lists it with source `analytics:events`. */
export const ANALYTICS_DLQ_STREAM = 'analytics:events:dlq:analytics';
