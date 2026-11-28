import { describe, expect, it, vi } from "vitest";
import type { KVNamespace } from "@cloudflare/workers-types";
import { deliverForwardRules } from "../src/forward";
import type { Env } from "../src/types";
import anthropicInvoice from "./fixtures/anthropic-invoice-no-ext.eml?raw";
import openaiReceipt from "./fixtures/openai-receipt-no-ext.eml?raw";
import otherSender from "./fixtures/other-sender.eml?raw";

vi.stubGlobal("console", { log: vi.fn(), warn: vi.fn(), error: vi.fn() });

const fixtures: Record<string, string> = {
	"anthropic-invoice-no-ext.eml": anthropicInvoice,
	"openai-receipt-no-ext.eml": openaiReceipt,
	"other-sender.eml": otherSender,
};
const fixture = (name: string) => new TextEncoder().encode(fixtures[name]);

function memoryKV(): KVNamespace {
	const store = new Map<string, string>();
	return {
		get: vi.fn(async (k: string) => store.get(k) ?? null),
		put: vi.fn(async (k: string, v: string) => void store.set(k, v)),
	} as unknown as KVNamespace;
}

function makeEnv(overrides: Partial<Env> = {}): Env {
	return {
		DB: memoryKV(),
		FORWARD_SENDERS: "noreply@tm.openai.com,invoice+statements@mail.anthropic.com",
		FORWARD_TO: "xiaol@nebusec.ai",
		FORWARD_SENDER_ADDRESS: "invoice@zenkexi.com",
		CC_SENDERS: "noreply@tm.openai.com",
		CC_TO: "receipts@mercury.com",
		CC_SENDER_ADDRESS: "invoice@zenkexi.com",
		EMAIL: { send: vi.fn().mockResolvedValue({ messageId: "x" }) },
		...overrides,
	};
}

function makeMessage(raw: Uint8Array, from: string) {
	const messageId = new TextDecoder().decode(raw).match(/^Message-ID: (.+)$/im)?.[1];
	return {
		from,
		rawSize: raw.byteLength,
		headers: new Headers(messageId ? { "message-id": messageId } : {}),
		forward: vi.fn().mockResolvedValue(undefined),
	};
}

type SendArg = { to: string | string[]; from: unknown; attachments: { filename: string; type: string }[] };
const sends = (env: Env) => (env.EMAIL!.send as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0] as SendArg);

describe("deliverForwardRules", () => {
	it("re-sends OpenAI mail with fixed PDF names and copies it to Mercury", async () => {
		const raw = fixture("openai-receipt-no-ext.eml");
		const env = makeEnv();
		const msg = makeMessage(raw, "bounce@tm.openai.com");
		await deliverForwardRules(msg, env, raw);

		expect(msg.forward).not.toHaveBeenCalled();
		const [primary, copy] = sends(env);
		expect(primary.to).toBe("xiaol@nebusec.ai");
		expect(primary.from).toEqual({ email: "invoice@zenkexi.com", name: "OpenAI (via Cloudflare)" });
		expect(primary.attachments.map((a) => [a.filename, a.type])).toEqual([
			["Receipt-2024-0001.pdf", "application/pdf"],
			["Invoice.PDF", "application/pdf"],
		]);
		expect(copy.to).toEqual(["receipts@mercury.com"]);
		expect(copy.from).toBe("invoice@zenkexi.com");
	});

	it("forwards Anthropic invoices to xiaol only, without the Mercury copy", async () => {
		const raw = fixture("anthropic-invoice-no-ext.eml");
		const env = makeEnv();
		const msg = makeMessage(raw, "bounce@mail.anthropic.com");
		await deliverForwardRules(msg, env, raw);

		const all = sends(env);
		expect(all).toHaveLength(1);
		expect(all[0].to).toBe("xiaol@nebusec.ai");
		expect(all[0].attachments[0].filename).toBe("Invoice-2026-0042.pdf");
	});

	it("forwards unchanged when no PDF name needs fixing", async () => {
		const raw = new TextEncoder().encode(
			"From: Anthropic <invoice+statements@mail.anthropic.com>\r\nTo: a@b.c\r\nSubject: hi\r\nMessage-ID: <plain@x>\r\n\r\nNo attachment",
		);
		const env = makeEnv();
		const msg = makeMessage(raw, "invoice+statements@mail.anthropic.com");
		await deliverForwardRules(msg, env, raw);
		expect(msg.forward).toHaveBeenCalledWith("xiaol@nebusec.ai");
		expect(sends(env)).toHaveLength(0);
	});

	it("ignores senders that are not listed", async () => {
		const raw = fixture("other-sender.eml");
		const env = makeEnv();
		const msg = makeMessage(raw, "someone@example.com");
		await deliverForwardRules(msg, env, raw);
		expect(msg.forward).not.toHaveBeenCalled();
		expect(sends(env)).toHaveLength(0);
	});

	it("does not send twice when Cloudflare retries the same message", async () => {
		const raw = fixture("openai-receipt-no-ext.eml");
		const env = makeEnv();
		await deliverForwardRules(makeMessage(raw, "x@y"), env, raw);
		await deliverForwardRules(makeMessage(raw, "x@y"), env, raw);
		expect(sends(env)).toHaveLength(2); // one re-send + one copy, not four
	});

	it("falls back to forwarding the original when the re-send fails", async () => {
		const raw = fixture("openai-receipt-no-ext.eml");
		const env = makeEnv({ EMAIL: { send: vi.fn().mockRejectedValue(new Error("boom")) } });
		const msg = makeMessage(raw, "x@y");
		await expect(deliverForwardRules(msg, env, raw)).resolves.toBeUndefined();
		expect(msg.forward).toHaveBeenCalledWith("xiaol@nebusec.ai");
	});
});
