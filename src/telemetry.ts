import { context, propagation, SpanStatusCode, trace, type Attributes } from '@opentelemetry/api';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { NodeSDK } from '@opentelemetry/sdk-node';

/** No-op unless OTEL_EXPORTER_OTLP_ENDPOINT is set. */
export function startTracing(serviceName: string): () => Promise<void> {
  if (!process.env.OTEL_EXPORTER_OTLP_ENDPOINT) return async () => {};
  process.env.OTEL_SERVICE_NAME ??= serviceName;
  const sdk = new NodeSDK({ traceExporter: new OTLPTraceExporter() });
  sdk.start();
  return () => sdk.shutdown();
}

export function traceCarrier(): Record<string, string> {
  const carrier: Record<string, string> = {};
  propagation.inject(context.active(), carrier);
  return carrier;
}

export function withSpan<T>(
  name: string,
  attributes: Attributes,
  parent: Record<string, string> | undefined,
  fn: () => Promise<T>,
): Promise<T> {
  const from = parent ? propagation.extract(context.active(), parent) : context.active();
  return trace
    .getTracer('workflow-engine')
    .startActiveSpan(name, { attributes }, from, async (span) => {
      try {
        return await fn();
      } catch (e) {
        span.setStatus({ code: SpanStatusCode.ERROR, message: (e as Error).message });
        throw e;
      } finally {
        span.end();
      }
    });
}
