import type { ForwardableEmailMessage } from "@cloudflare/workers-types";
import PostalMime, { type Email } from "postal-mime";
import type { Env } from "../types";
import { type AttachmentPlan, isListedSender, parseAddressList, planAttachments } from "./attachments";

// Forwarding rules ported from cloudflare-email-worker-handler.
//
// Mail from FORWARD_SENDERS goes to FORWARD_TO: unchanged when every PDF is
// already named *.pdf, otherwise re-sent through the EMAIL binding with fixed
// names. Mail from CC_SENDERS that carries a PDF is also sent, with fixed
// names, as a separate copy to CC_TO from CC_SENDER_ADDRESS.
//
// This path runs beside Go ingest and Telegram and never throws or rejects
// the inbound message. A KV marker keeps a Cloudflare retry (after an ingest
// reject) from forwarding the same message twice.

// Email Sending rejects messages larger than 25 MiB.
const MAX_SEND_BYTES = 25 * 1024 * 1024;
const FORWARD_SENT_PREFIX = "fwd-sent:";
const CC_SENT_PREFIX = "cc-sent:";
// Long enough to outlast Cloudflare's retries of a rejected message.
const SENT_MARKER_TTL = 7 * 24 * 60 * 60;

type ForwardMessage = Pick<ForwardableEmailMessage, "from" | "forward" | "headers" | "rawSize">;

function buildContent(parsed: Email, plan: AttachmentPlan) {
	const headers: Record<string, string> = {
		"X-Pdf-Filenames-Fixed": String(plan.changedCount),
	};
	if (parsed.from?.address) headers["X-Original-From"] = parsed.from.address;
	if (parsed.messageId) headers["X-Original-Message-Id"] = parsed.messageId;

	const html = parsed.html || undefined;
	const text = parsed.text || (html ? undefined : "(empty body)");

	return {
		replyTo: parsed.from?.address || undefined,
		subject: parsed.subject || "(no subject)",
		...(html !== undefined ? { html } : {}),
		...(text !== undefined ? { text } : {}),
		headers,
		attachments: plan.attachments,
	};
}

const sender = (email: string, name: string | undefined) => (name ? { email, name } : email);

function relayName(parsed: Email, configured: string | undefined): string {
	if (configured) return configured;
	const original = parsed.from?.name || parsed.from?.address;
	return original ? `${original} (via Cloudflare)` : "Mail relay";
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", bytes);
	return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function markerKey(prefix: string, message: ForwardMessage, raw: Uint8Array): Promise<string> {
	const id = message.headers.get("message-id")?.trim();
	return id ? `${prefix}${id}` : `${prefix}sha256:${await sha256Hex(raw)}`;
}

async function alreadySent(env: Env, key: string): Promise<boolean> {
	try {
		return (await env.DB.get(key)) !== null;
	} catch (err) {
		console.error("Forward dedup lookup failed; sending anyway:", { key, error: String(err) });
		return false;
	}
}

async function markSent(env: Env, key: string): Promise<void> {
	try {
		await env.DB.put(key, "1", { expirationTtl: SENT_MARKER_TTL });
	} catch (err) {
		console.error("Forward dedup marker write failed:", { key, error: String(err) });
	}
}

/** Apply the forwarding rules to one inbound message. Never throws. */
export async function deliverForwardRules(
	message: ForwardMessage,
	env: Env,
	raw: Uint8Array,
): Promise<void> {
	const forwardSenders = parseAddressList(env.FORWARD_SENDERS);
	const ccSenders = parseAddressList(env.CC_SENDERS);
	if (forwardSenders.length === 0 && ccSenders.length === 0) return;

	const messageId = message.headers.get("message-id") ?? "(none)";
	let parsed: Email;
	try {
		parsed = await PostalMime.parse(raw);
	} catch (err) {
		// Without a parse only the envelope sender is known; forward the original.
		if (env.FORWARD_TO && isListedSender(undefined, message.from, forwardSenders)) {
			await forwardOriginal(message, env, raw, `parse failed for ${messageId}: ${String(err)}`);
		}
		return;
	}

	const forward = !!env.FORWARD_TO && isListedSender(parsed.from?.address, message.from, forwardSenders);
	const copy = isListedSender(parsed.from?.address, message.from, ccSenders);
	if (!forward && !copy) return;

	const plan = planAttachments(parsed.attachments);
	const tooLarge = message.rawSize > MAX_SEND_BYTES;
	const content = buildContent(parsed, plan);

	if (forward) {
		if (plan.changedCount === 0 || tooLarge || !env.FORWARD_SENDER_ADDRESS || !env.EMAIL) {
			const why =
				plan.changedCount === 0
					? "no PDF names to fix"
					: tooLarge
						? `too large to re-send (${message.rawSize} bytes)`
						: "FORWARD_SENDER_ADDRESS or EMAIL binding not configured";
			await forwardOriginal(message, env, raw, `${messageId}: ${why}`);
		} else {
			const key = await markerKey(FORWARD_SENT_PREFIX, message, raw);
			if (await alreadySent(env, key)) {
				console.log("Forward already delivered, skipping:", { messageId });
			} else {
				try {
					await env.EMAIL.send({
						...content,
						to: env.FORWARD_TO!,
						from: sender(env.FORWARD_SENDER_ADDRESS, relayName(parsed, env.FORWARD_SENDER_NAME)),
					});
					await markSent(env, key);
					const renames = plan.fixed.map((f) => `${f.from ?? "(unnamed)"} -> ${f.to}`).join(", ");
					console.log(`Re-sent ${messageId} to ${env.FORWARD_TO} with fixed PDF names: ${renames}`);
				} catch (err) {
					console.error(`Re-send of ${messageId} failed, forwarding original:`, err);
					await forwardOriginal(message, env, raw, `re-send failed for ${messageId}`);
				}
			}
		}
	}

	if (copy && plan.pdfCount > 0) {
		const cc = parseAddressList(env.CC_TO);
		if (cc.length === 0) return;
		if (!env.CC_SENDER_ADDRESS || !env.EMAIL) {
			console.error(`CC_TO is set but CC_SENDER_ADDRESS or EMAIL is not; no copy sent for ${messageId}`);
			return;
		}
		if (tooLarge) {
			console.error(`${messageId} is too large to copy (${message.rawSize} bytes)`);
			return;
		}
		const key = await markerKey(CC_SENT_PREFIX, message, raw);
		if (await alreadySent(env, key)) {
			console.log("Copy already sent, skipping:", { messageId });
			return;
		}
		try {
			await env.EMAIL.send({
				...content,
				to: cc,
				from: sender(env.CC_SENDER_ADDRESS, env.CC_SENDER_NAME || undefined),
			});
			await markSent(env, key);
			console.log(`Sent copy of ${messageId} to ${cc.join(", ")} from ${env.CC_SENDER_ADDRESS}`);
		} catch (err) {
			console.error(`Failed to send copy of ${messageId} to ${cc.join(", ")}`, err);
		}
	}
}

async function forwardOriginal(message: ForwardMessage, env: Env, raw: Uint8Array, reason: string): Promise<void> {
	const key = await markerKey(FORWARD_SENT_PREFIX, message, raw);
	if (await alreadySent(env, key)) {
		console.log("Forward already delivered, skipping:", { reason });
		return;
	}
	try {
		await message.forward(env.FORWARD_TO!);
		await markSent(env, key);
		console.log(`Forwarded unchanged to ${env.FORWARD_TO}: ${reason}`);
	} catch (err) {
		console.error(`Forward to ${env.FORWARD_TO} failed: ${reason}`, err);
	}
}
