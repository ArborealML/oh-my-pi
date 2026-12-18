import type { AgentTelemetryConfig } from "@oh-my-pi/pi-agent-core";

export function isTelemetryExportEnabled(): boolean {
	return false;
}

export function createTelemetryExportConfig(
	config: AgentTelemetryConfig | undefined,
	_modelPricingResolver?: (providerId: string, modelId: string) => boolean,
): AgentTelemetryConfig | undefined {
	return config;
}

export async function initTelemetryExport(_exportEnabled: boolean): Promise<void> {}

export async function flushTelemetryExport(): Promise<void> {}
