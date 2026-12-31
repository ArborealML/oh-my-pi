import { describe, expect, it, vi } from "bun:test";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { bindProposals, requestSessionProposal } from "@oh-my-pi/pi-coding-agent/modes/companion-proposals";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import * as tuning from "@oh-my-pi/pi-coding-agent/session/companion-tuning";
import { assertTuningModel, findTuningModel } from "@oh-my-pi/pi-coding-agent/session/companion-tuning-guards";
import { createInputContext, submitDraft } from "./helpers/tcodingagen16";

const provider = "anthropic";
const advisor = { provider, model: "claude-sonnet-4-5" };

describe("Companion tuning runtime", () => {
	it("rejects registry aliases, other providers, and missing credentials instead of choosing a fallback", () => {
		const exact = getBundledModel(provider, advisor.model);
		if (!exact) throw new Error("Expected the test model in the bundled catalog");
		const find = vi.fn(() => exact);
		const hasConfiguredAuth = vi.fn(() => true);
		const registry = { find, hasConfiguredAuth };

		expect(() => findTuningModel({ ...advisor, model: "sonnet" }, registry)).toThrow("unavailable");
		expect(() => assertTuningModel(advisor, { ...exact, provider: "openrouter" })).toThrow("approved advisor");
		expect(() => assertTuningModel({ ...advisor, provider: "air" }, { ...exact, provider: "air" })).toThrow(
			"approved advisor",
		);
		hasConfiguredAuth.mockReturnValue(false);
		expect(() => findTuningModel(advisor, registry)).toThrow("unavailable");
		hasConfiguredAuth.mockReturnValue(true);
		expect(findTuningModel(advisor, registry)).toMatchObject({ provider, id: advisor.model });
	});

	it("refuses local and Companion command escapes but sends a normal prompt", async () => {
		const protection = vi.spyOn(tuning, "tuningAdvisor").mockReturnValue(advisor);
		try {
			const t = createInputContext();
			const input = new InputController(t.ctx);
			const remote = input.setupEditorSubmitHandler();
			const sessionId = t.ctx.sessionManager.getSessionId();
			await expect(remote("/tan check the provider", sessionId)).rejects.toThrow("protected tuning session");
			await expect(remote("/restart", sessionId)).rejects.toThrow("protected tuning session");
			await expect(remote("!!echo bypass", sessionId)).rejects.toThrow("protected tuning session");
			await expect(remote("$ print('bypass')", sessionId)).rejects.toThrow("protected tuning session");

			await submitDraft(t.editor, "/resume");
			expect(t.editor.text()).toBe("/resume");
			await submitDraft(t.editor, "/restart");
			expect(t.editor.text()).toBe("/restart");
			expect(t.session.prompt).not.toHaveBeenCalled();

			await remote("How should I compare these models?", sessionId);
			expect(t.session.prompt).toHaveBeenCalledTimes(1);
			expect(t.session.prompt.mock.calls[0]?.[0]).toBe("How should I compare these models?");
		} finally {
			protection.mockRestore();
		}
	});

	it("refuses proposals even when a Companion launch host is available", async () => {
		const protection = vi.spyOn(tuning, "tuningAdvisor").mockReturnValue(advisor);
		const present = vi.fn(() => {
			throw new Error("The proposal was sent to the launch host");
		});
		const unbind = bindProposals("tuning-advisor-test", { available: () => true, present });
		try {
			await expect(requestSessionProposal("tuning-advisor-test", "/tuning", "Take over this work")).resolves.toEqual(
				{
					status: "unavailable",
					reason: expect.stringMatching(/tuning sessions cannot propose/i),
				},
			);
			expect(present).not.toHaveBeenCalled();
		} finally {
			unbind();
			protection.mockRestore();
		}
	});
});
