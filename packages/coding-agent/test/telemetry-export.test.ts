import { expect, test } from "bun:test";
import { createTelemetryExportConfig, flushTelemetryExport, initTelemetryExport, isTelemetryExportEnabled } from "../src/telemetry-export";

test("OTLP environment variables cannot enable exports in the Arboreal CLI", async () => {
	const oldEndpoint = process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
	process.env.OTEL_EXPORTER_OTLP_ENDPOINT = "http://127.0.0.1:19691";
	try {
		await initTelemetryExport(true);
		expect(isTelemetryExportEnabled()).toBe(false);
		expect(createTelemetryExportConfig(undefined)).toBeUndefined();
		await flushTelemetryExport();
	} finally {
		if (oldEndpoint === undefined) delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
		else process.env.OTEL_EXPORTER_OTLP_ENDPOINT = oldEndpoint;
	}
});
