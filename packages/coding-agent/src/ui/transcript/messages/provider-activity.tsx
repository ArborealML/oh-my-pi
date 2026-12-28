/** @jsxImportSource @oh-my-pi/pi-tui */
import type { ProviderActivity } from "@oh-my-pi/pi-ai";
import { type Accessor, computed, type JSXNode, type Reactive, read } from "@oh-my-pi/pi-tui";
import { flattenLine, normalizeLineEndings } from "@oh-my-pi/pi-tui/text/sanitize";
import { replaceTabs } from "@oh-my-pi/pi-tui/text/width";
import { sanitizeText } from "@oh-my-pi/pi-utils";
import type { TspCardStatus, TspChecklistItem, TspChecklistPhase } from "@oh-my-pi/pi-wire";
import type { SecretObfuscator } from "../../../secrets/obfuscator";
import { PREVIEW_LIMITS, previewLine, shortenEmbeddedPaths, TRUNCATE_LENGTHS } from "../../../utils/render-utils";
import { cardExpansion } from "../expansion";
import { providerDisplayText } from "../provider-text";

const CARD_STATUS: Readonly<Record<ProviderActivity["status"], TspCardStatus>> = {
	pending: "pending",
	in_progress: "running",
	completed: "done",
	failed: "error",
	cancelled: "cancelled",
};

const TASK_STATUS: Readonly<
	Record<NonNullable<ProviderActivity["tasks"]>[number]["status"], TspChecklistItem["status"]>
> = {
	pending: "pending",
	in_progress: "active",
	completed: "done",
	abandoned: "dropped",
};

/** A provider's own activity. Plain text only: no tool presenter, arguments, result or actions. */
export function ProviderActivityCard(props: {
	readonly slot: string;
	readonly activity: Accessor<ProviderActivity | undefined>;
	readonly expanded?: Reactive<boolean>;
	readonly visible?: Reactive<boolean>;
	readonly live: Accessor<boolean>;
	readonly obfuscator?: () => SecretObfuscator | undefined;
}): JSXNode {
	const fold = cardExpansion(props.expanded ?? false);
	const status = () => props.activity()?.status;
	const plain = (raw: string): string => {
		const clean = sanitizeText(normalizeLineEndings(raw));
		const streaming = props.live() && (status() === "in_progress" || status() === "pending");
		return shortenEmbeddedPaths(
			replaceTabs(sanitizeText(providerDisplayText(clean, props.obfuscator?.(), streaming))),
		);
	};
	const name = computed(() => previewLine(plain(props.activity()?.name ?? ""), TRUNCATE_LENGTHS.SHORT) || "activity");
	const title = computed(() => previewLine(plain(props.activity()?.title ?? ""), TRUNCATE_LENGTHS.TITLE) || name());
	const detail = computed(() => plain(props.activity()?.detail ?? "").trimEnd());
	const phases = computed((): readonly TspChecklistPhase[] => {
		const tasks = props.activity()?.tasks;
		if (!tasks?.length) return [];
		return [
			{
				id: "plan",
				title: title(),
				items: tasks.map((task, index) => ({
					id: String(index),
					text: flattenLine(plain(task.content)),
					status: TASK_STATUS[task.status],
				})),
			},
		];
	});
	const hasDetail = computed(() => detail() !== "");
	const hasTasks = computed(() => phases().length > 0);
	const expandable = computed(() => hasDetail() || hasTasks());
	return (
		<tool
			key={props.slot}
			role="omp.provider.activity"
			name={name}
			title={title}
			status={() => CARD_STATUS[status() ?? "pending"]}
			note={() => (status() === "pending" ? "queued" : status() === "cancelled" ? "cancelled" : undefined)}
			frame="card"
			collapsible={expandable}
			collapsed={() => (expandable() ? !fold.expanded() : undefined)}
			preview={{ lines: PREVIEW_LIMITS.COLLAPSED_LINES }}
			hidden={() => read(props.visible) === false || undefined}
			term={() => ({ live: props.live() })}
			onToggle={fold.toggle}
		>
			{() => hasDetail() && <text key="detail" text={detail} wrap="word" />}
			{() => hasTasks() && <checklist key="plan" phases={phases} mode="full" />}
		</tool>
	);
}
