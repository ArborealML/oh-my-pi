import { batch, createRoot, effect, type Signal, signal, untrack } from "@oh-my-pi/pi-tui";
import { cardContext, fieldError, formContext } from "../../tools/html-form/data";
import { type FormBlock, spansText } from "../../tools/html-form/parse";
import { type HtmlFormModel, OTHER_ROW, type SwipeDeckModel } from "../../ui/forms/html-form";
import type { AskDialogModel } from "../../ui/overlays/panels/ask-dialog";
import type { HookTextDialogHandle } from "../../ui/overlays/panels/hook-dialogs";
import type { SearchSelectorHandle } from "../../ui/overlays/pickers/search-selector";
import { CompanionAnswerRejected, type CompanionDialog } from "../companion-bridge";

export type PublishCompanionDialog = (dialog?: CompanionDialog) => void;

interface Page {
	key: string;
	identity?: object;
	title: string;
	choices: readonly { label: string; run: (text: string) => void }[];
	input?: CompanionDialog["input"];
	cancel(): void;
}

function dialogText(text: string, multiline: boolean): string {
	return multiline ? text.replace(/\r\n?/g, "\n") : text.replace(/[\r\n\t]+/g, " ");
}

function editorPage(
	key: string,
	title: string,
	value: string,
	multiline: boolean,
	submit: (value: string) => void,
	cancel: () => void,
): Page {
	return { key, title, choices: [{ label: "Submit", run: submit }], input: { value, multiline }, cancel };
}

function samePage(a: Page | undefined, b: Page | undefined): boolean {
	return (
		a === b ||
		(a !== undefined &&
			b !== undefined &&
			a.key === b.key &&
			a.identity === b.identity &&
			a.title === b.title &&
			a.input?.value === b.input?.value &&
			a.input?.multiline === b.input?.multiline &&
			a.choices.length === b.choices.length &&
			a.choices.every((choice, i) => choice.label === b.choices[i]?.label))
	);
}

/** Local edits can stale a callback before the next publish; delivery retires it even on an unchanged page. */
function watchPage(publish: PublishCompanionDialog, read: () => Page | undefined, restart?: () => void): () => void {
	return createRoot(dispose => {
		let current: { page: Page; claimed: boolean } | undefined;
		const sync = (page: Page | undefined) => {
			if (!current?.claimed && samePage(page, current?.page)) return;
			if (!page) {
				current = undefined;
				untrack(() => publish());
				return;
			}
			const frame = { page, claimed: false };
			current = frame;
			untrack(() =>
				publish({
					title: page.title,
					options: page.choices.map(choice => choice.label),
					input: page.input,
					answer: (index, text) => {
						if (frame !== current || frame.claimed) {
							throw new CompanionAnswerRejected("This dialog changed. Use the current question.");
						}
						const latest = read();
						if (!samePage(page, latest)) {
							sync(latest);
							throw new CompanionAnswerRejected("This dialog changed. Use the current question.");
						}
						const choice = index === null ? undefined : page.choices[index];
						if (
							index === null
								? text !== undefined
								: !choice || (page.input ? typeof text !== "string" : text !== undefined)
						) {
							throw new CompanionAnswerRejected("That answer does not match the current question.");
						}
						frame.claimed = true;
						try {
							batch(() => {
								if (choice) {
									restart?.();
									choice.run(page.input ? dialogText(text!, page.input.multiline) : "");
								} else page.cancel();
							});
						} finally {
							if (current === frame) sync(read());
						}
					},
				}),
			);
		};
		effect(() => sync(read()));
		return () => {
			current = undefined;
			dispose();
		};
	});
}

export function mirrorTextDialog(
	publish: PublishCompanionDialog,
	title: string,
	editor: HookTextDialogHandle,
	multiline: boolean,
	isOpen: () => boolean,
): () => void {
	return watchPage(publish, () =>
		isOpen()
			? editorPage(
					"text",
					title,
					editor.text(),
					multiline,
					text => {
						if (text !== editor.text()) editor.setText(text);
						editor.submit();
					},
					editor.cancel,
				)
			: undefined,
	);
}

export function mirrorSearch(
	publish: PublishCompanionDialog,
	title: string,
	search: SearchSelectorHandle,
	isOpen: () => boolean,
): () => void {
	const editing = signal(false);
	const pageNumber = signal(0);
	const PAGE_SIZE = 16;
	return watchPage(publish, () => {
		if (!isOpen()) return undefined;
		const query = search.query();
		if (editing())
			return editorPage(
				"search-query",
				`Search: ${title}`,
				query,
				false,
				text => {
					search.setQuery(text);
					pageNumber.set(0);
					editing.set(false);
				},
				() => editing.set(false),
			);
		const results = search.results();
		const page = Math.min(pageNumber(), Math.max(0, Math.ceil(results.length / PAGE_SIZE) - 1));
		const offset = page * PAGE_SIZE;
		const choices: Page["choices"][number][] = [{ label: "Edit search", run: () => editing.set(true) }];
		for (const choice of results.slice(offset, offset + PAGE_SIZE)) {
			choices.push({
				label: choice.description ? `${choice.label}\n${choice.description}` : choice.label,
				run: choice.select,
			});
		}
		if (page > 0) choices.push({ label: "Previous results", run: () => pageNumber.set(page - 1) });
		if (offset + PAGE_SIZE < results.length)
			choices.push({ label: "Next results", run: () => pageNumber.set(page + 1) });
		return {
			key: `search:${page}`,
			identity: results,
			title: [title, query && `Search: ${query}`, search.status()].filter(Boolean).join("\n"),
			choices,
			cancel: search.cancel,
		};
	});
}

export interface CompanionAskEditor {
	id: number;
	title: string;
	handle: HookTextDialogHandle;
}

export function mirrorAsk(
	publish: PublishCompanionDialog,
	model: AskDialogModel,
	editor: Signal<CompanionAskEditor | undefined>,
): () => void {
	return watchPage(
		publish,
		() => {
			model.rev();
			if (model.closed) return undefined;
			const index = model.current;
			const editing = editor();
			if (editing)
				return editorPage(
					`ask-editor:${index}:${editing.id}`,
					editing.title,
					editing.handle.text(),
					true,
					text => {
						if (text !== editing.handle.text()) editing.handle.setText(text);
						editing.handle.submit();
					},
					editing.handle.cancel,
				);
			const question = model.questions[index];
			if (!question) return undefined;
			const state = model.states[index]!;
			const title =
				model.questions.length === 1
					? question.question
					: `${index + 1} of ${model.questions.length}\n${question.question}`;
			const choices: Page["choices"][number][] = model.rows(question).map(row => {
				const option = row.optionIndex === undefined ? undefined : question.options[row.optionIndex];
				const selected = option ? state.selected.has(option.label) : state.customInput !== undefined;
				const mark = question.multi ? (selected ? "[x] " : "[ ] ") : selected ? "[Selected] " : "";
				return {
					label: `${mark}${row.label}${option?.description?.trim() ? `\n${option.description}` : ""}`,
					run: () => {
						model.commit(row, false);
						model.touch();
					},
				};
			});
			if (question.multi) {
				choices.push({
					label: index + 1 < model.questions.length ? "Next" : "Submit",
					run: () => {
						model.advance();
						model.touch();
					},
				});
			}
			if (index > 0) choices.push({ label: "Back", run: () => model.action(`open:${index - 1}`, "") });
			return { key: `ask:${index}`, title, choices, cancel: () => model.finishCancel() };
		},
		() => model.resetCountdown(),
	);
}

function hasMedia(blocks: readonly FormBlock[]): boolean {
	return blocks.some(block => block.kind === "image" || block.kind === "svg" || block.kind === "mermaid");
}

export function mirrorForm(
	publish: PublishCompanionDialog,
	model: HtmlFormModel,
	restart: () => void,
): (() => void) | undefined {
	if (
		model.fields.some(field => field.kind === "text" && field.type === "password") ||
		model.form.sections.some(section => hasMedia(section.blocks))
	)
		return undefined;
	const editing = signal<number | undefined>(undefined);
	const other = signal<number | undefined>(undefined);
	const pickingNote = signal(false);
	const context = formContext(model.form).join("\n\n");
	return watchPage(
		publish,
		() => {
			const selected = editing();
			const index = selected === model.active() ? selected : undefined;
			const answers = model.answers();
			const note = model.note();
			if (note) {
				const field = model.field(note.field);
				const label = field.kind === "choice" ? spansText(field.options[note.option]!.label) : "";
				return editorPage(
					`form-note:${note.field}:${note.option}`,
					`Note: ${label || model.question(note.field)}`,
					note.line.text,
					true,
					text => {
						if (text !== note.line.text) model.setBoxText(text);
						model.saveNote();
					},
					() => model.keepNote(),
				);
			}
			if (index === undefined) {
				const choices: Page["choices"][number][] = model.fields.flatMap((field, i) => {
					if (!model.reachable(i)) return [];
					const value = model.value(i);
					const error = fieldError(field, value);
					const label = model.question(i) || `Field ${i + 1}`;
					const answer = answers[i]!;
					const summary =
						field.kind === "text"
							? answer.text.text
							: [
									...[...answer.checked].map(option => spansText(field.options[option]!.label)),
									...(answer.otherChosen ? [answer.other.text] : []),
								]
									.filter(Boolean)
									.join(", ");
					return [
						{
							label: [label, summary, error].filter(Boolean).join("\n"),
							run: () => {
								model.open(i);
								other.set(undefined);
								pickingNote.set(false);
								editing.set(i);
							},
						},
					];
				});
				choices.push({ label: "Submit", run: () => model.submit() });
				for (const action of model.actions) choices.push({ label: action.label, run: () => model.act(action.id) });
				return { key: "form", title: context || "Answer the form", choices, cancel: () => model.cancel() };
			}
			const field = model.field(index);
			const answer = answers[index]!;
			const error = fieldError(field, model.value(index));
			const title = `${model.question(index) || `Field ${index + 1}`}${error ? `\n${error}` : ""}`;
			const back = () => editing.set(undefined);
			if (field.kind === "text" || (other() === index && model.row() === OTHER_ROW)) {
				const isText = field.kind === "text";
				const value = isText ? answer.text.text : answer.other.text;
				return editorPage(
					`form:${index}:${isText ? "text" : "other"}`,
					isText ? title : `Other: ${title}`,
					value,
					isText && field.multiline,
					text => {
						if (text !== value) {
							if (!model.setBoxText(text)) throw new Error("This form field is no longer editable.");
						} else if (field.kind === "choice" && !field.multi && !answer.otherChosen && text.trim() !== "") {
							model.chooseOther(index);
						}
						back();
					},
					back,
				);
			}
			const chooseNote = pickingNote();
			const choices: Page["choices"][number][] = [];
			for (const [i, option] of field.options.entries()) {
				if (option.disabled) continue;
				const label = `${answer.checked.has(i) ? "[Selected] " : ""}${spansText(option.label).trim() || option.value}`;
				choices.push({
					label,
					run: () => {
						if (chooseNote) {
							model.open(index);
							model.startNote(i);
							pickingNote.set(false);
						} else {
							model.pick(index, i);
							if (!field.multi) back();
						}
					},
				});
			}
			if (chooseNote) {
				return {
					key: `form:${index}:choose-note`,
					title: `Choose an option to add a note\n${title}`,
					choices,
					cancel: () => pickingNote.set(false),
				};
			}
			if (field.other)
				choices.push({
					label: "Other (type your own)",
					run: () => {
						model.open(index);
						model.row.set(OTHER_ROW);
						other.set(index);
					},
				});
			if (field.options.some(option => !option.disabled)) {
				choices.push({ label: "Add an option note", run: () => pickingNote.set(true) });
			}
			choices.push({ label: "Done", run: back });
			return { key: `form:${index}:choice`, title, choices, cancel: back };
		},
		restart,
	);
}

export function mirrorDeck(
	publish: PublishCompanionDialog,
	model: SwipeDeckModel,
	restart: () => void,
): (() => void) | undefined {
	if (model.cards.some(card => hasMedia(card.blocks))) return undefined;
	return watchPage(
		publish,
		() => {
			const index = model.current();
			const card = model.cards[index];
			const draft = model.note();
			const title = card && [model.questions[index], cardContext(card)].filter(Boolean).join("\n\n");
			if (draft)
				return editorPage(
					`deck-note:${index}`,
					`Note: ${title}`,
					draft.text,
					false,
					text => {
						model.note.set({ text, cursor: text.length });
						model.saveNote();
					},
					() => model.keepNote(),
				);
			const choices: Page["choices"][number][] = card
				? [
						{ label: card.yes, run: () => model.decide("yes") },
						{ label: card.no, run: () => model.decide("no") },
						{ label: "Skip", run: () => model.decide("skip") },
						{ label: "Add note", run: () => model.startNote() },
					]
				: [];
			if (index > 0) choices.push({ label: "Back", run: () => model.back() });
			choices.push({ label: "Submit", run: () => model.submit() });
			return { key: `deck:${index}`, title: title || "Review your answers", choices, cancel: () => model.cancel() };
		},
		restart,
	);
}
