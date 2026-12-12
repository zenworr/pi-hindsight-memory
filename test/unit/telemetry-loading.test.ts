import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { HindsightClient } from "../../src/hindsight/client.js";
import { defaultConfig } from "../../src/common/config.js";
import { startTelemetry } from "../../src/common/telemetry.js";

// This suite runs in its own Node process because the other telemetry tests import SDKs for their
// in-memory exporters. The same import graph is shared by the read-only status/retrieval workers.
const require = createRequire(import.meta.url);
const heavyModules = [
  "@opentelemetry/resources", "@opentelemetry/sdk-trace-base", "@opentelemetry/sdk-metrics", "@opentelemetry/sdk-logs",
  "@opentelemetry/exporter-trace-otlp-proto", "@opentelemetry/exporter-metrics-otlp-proto", "@opentelemetry/exporter-logs-otlp-proto",
];

function assertUnloaded() {
  for (const name of heavyModules) assert.equal(require.cache[require.resolve(name)], undefined, `${name} loaded without configured telemetry`);
}

test("importing the client and using it without enabled telemetry does not load the SDK or exporters", async (t) => {
  assertUnloaded();
  await startTelemetry("hindsight-retrieval")();
  assertUnloaded();

  const env = { OTEL_SDK_DISABLED: "true", OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:1" };
  for (const [key, value] of Object.entries(env)) {
    const before = process.env[key];
    t.after(() => { if (before === undefined) delete process.env[key]; else process.env[key] = before; });
    process.env[key] = value;
  }
  const stop = startTelemetry("hindsight-retrieval");
  const config = defaultConfig().hindsight;
  const client = new HindsightClient(config, (_url, init) => {
    assert.equal((init?.headers as Record<string, string>).traceparent, undefined);
    return Promise.resolve(new Response(JSON.stringify({ status: "healthy" })));
  }, "fake-token");
  try { assert.deepEqual(await client.health(), { status: "healthy" }); }
  finally { await stop(); }
  assertUnloaded();
});
