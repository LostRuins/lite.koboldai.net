/* split: src/session/context-management.js */
/*
 * Automatic Context Management adapter for KoboldAI Lite.
 *
 * The KoboldCpp runtime owns token accounting, policy, and compaction.
 * Lite owns the complete session snapshot, browser archive, settings, and
 * safe UI rollover. This adapter has no knowledge of any particular external
 * persistence server; IndexedDB is the default persistence provider.
 */
var context_management_session_id = null;
var context_management_turn_continuation = false;
var context_management_poll_in_progress = false;
var context_management_maintenance_in_progress = false;
var context_management_pending = false;
var context_management_resume_required = false;
var context_management_pending_user_request = "";
var context_management_pending_timer = null;
var context_management_required_timer = null;
var context_management_last_status = null;
var context_management_supported = false;
var context_management_capabilities = null;
var context_management_resume_prompt_key_prefix = "context_management_resume_";

function context_management_backend_available() {
	return !!(custom_kobold_endpoint && koboldcpp_version && !custom_oai_key);
}

function context_management_get_session_id() {
	if (context_management_session_id) return context_management_session_id;
	try { context_management_session_id = sessionStorage.getItem("koboldcpp_context_session_id"); } catch (e) {}
	if (!context_management_session_id) {
		let randomPart = "";
		try {
			randomPart = window.crypto && typeof window.crypto.randomUUID === "function"
				? window.crypto.randomUUID().replace(/-/g, "")
				: "";
		} catch (e) {}
		if (!randomPart) randomPart = Date.now().toString(36) + Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2);
		context_management_session_id = ("lite_" + randomPart).slice(0, 64);
		try { sessionStorage.setItem("koboldcpp_context_session_id", context_management_session_id); } catch (e) {}
	}
	return context_management_session_id;
}

function context_management_new_session_id() {
	context_management_session_id = null;
	try { sessionStorage.removeItem("koboldcpp_context_session_id"); } catch (e) {}
	return context_management_get_session_id();
}

function context_management_base_url() {
	return String(custom_kobold_endpoint || "").replace(/\/+$/, "") + "/api/extra/context-management";
}

async function context_management_request(method, route, payload = null, sessionId = null) {
	const url = apply_proxy_url(context_management_base_url() + "/" + route, true);
	const headers = get_kobold_header();
	const sid = sessionId || context_management_get_session_id();
	if (sid) headers["X-KoboldCpp-Session-ID"] = sid;
	const options = { method: method, headers: headers, cache: "no-store" };
	if (payload !== null) options.body = JSON.stringify(payload);
	const response = await fetch(url, options);
	let data;
	try { data = await response.json(); }
	catch (e) { throw new Error("Context-management endpoint returned invalid JSON (HTTP " + response.status + ")"); }
	if (!response.ok) {
		const message = data && (data.message || data.error || data.detail);
		const error = new Error((typeof message === "string" ? message : JSON.stringify(message || data)) + " (HTTP " + response.status + ")");
		error.code = data && data.code;
		error.status = response.status;
		error.payload = data;
		throw error;
	}
	return data;
}

function context_management_get_config() {
	return {
		enabled: !!localsettings.context_management_enabled,
		normal_threshold_percent: Number(localsettings.context_management_normal_threshold || 60),
		critical_threshold_percent: Number(localsettings.context_management_critical_threshold || 80),
		maintenance_reserve_percent: Number(localsettings.context_management_reserve_percent || 20),
		archive_before_compaction: true,
		verify_checkpoint_before_reset: true
	};
}

function context_management_get_context_limit() {
	let limit = Number(koboldcpp_true_maxctx || 0);
	if (!(limit > 0)) limit = Number(localsettings.max_context_length || 0);
	return Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 0;
}

async function context_management_check_capabilities() {
	if (!context_management_backend_available()) return false;
	try {
		context_management_capabilities = await context_management_request("GET", "capabilities");
		context_management_supported = !!(context_management_capabilities && context_management_capabilities.supported && context_management_capabilities.protocol_version >= 1);
	} catch (error) {
		context_management_supported = false;
		if (!String(error.message || error).includes("HTTP 404")) console.debug("Context management is not available on this server:", error);
	}
	const enable = document.getElementById("context_management_enabled");
	if (enable) {
		enable.disabled = !context_management_supported;
		enable.title = context_management_supported ? "Enable automatic context maintenance for this KoboldCpp server." : "The connected server does not advertise context-management support.";
	}
	const info = document.getElementById("context_management_support_info");
	if (info) info.textContent = context_management_supported ? "Supported by the connected KoboldCpp server." : "Requires a KoboldCpp server with Automatic Context Management support.";
	return context_management_supported;
}

async function context_management_sync_config() {
	if (!context_management_backend_available() || !context_management_supported) return null;
	return await context_management_request("POST", "configure", { config: context_management_get_config() }, context_management_get_session_id());
}

async function context_management_sha256(text) {
	if (!window.crypto || !window.crypto.subtle || !window.TextEncoder) {
		throw new Error("SHA-256 verification is unavailable in this browser context");
	}
	const bytes = new TextEncoder().encode(text);
	const digest = await window.crypto.subtle.digest("SHA-256", bytes);
	return Array.from(new Uint8Array(digest)).map(value => value.toString(16).padStart(2, "0")).join("");
}

async function context_management_store_verified(key, value) {
	const serialized = typeof value === "string" ? value : JSON.stringify(value);
	await indexeddb_save(key, serialized, true);
	const readback = await indexeddb_load(key, null);
	if (readback !== serialized) throw new Error("Local read-back verification failed: " + key);
	return { ref: key, sha256: await context_management_sha256(serialized) };
}

async function context_management_read_verified(key, expectedSha256) {
	const serialized = await indexeddb_load(key, null);
	if (typeof serialized !== "string") throw new Error("Saved maintenance data is missing: " + key);
	const digest = await context_management_sha256(serialized);
	if (expectedSha256 && digest.toLowerCase() !== String(expectedSha256).toLowerCase()) {
		throw new Error("Saved maintenance data failed SHA-256 verification: " + key);
	}
	return { serialized: serialized, value: JSON.parse(serialized), sha256: digest };
}

function context_management_pending_key(sessionId) {
	return "context_management_pending_" + sessionId;
}

async function context_management_load_pending(sessionId) {
	const serialized = await indexeddb_load(context_management_pending_key(sessionId), null);
	if (typeof serialized !== "string" || !serialized) return null;
	try { return JSON.parse(serialized); }
	catch (e) { throw new Error("Pending context-maintenance record is corrupt; original conversation was retained"); }
}

async function context_management_save_pending(meta) {
	await context_management_store_verified(context_management_pending_key(meta.session_id), meta);
	try { sessionStorage.setItem("koboldcpp_context_pending_old_session", meta.session_id); } catch (e) {}
}

function context_management_has_tool_calls(response) {
	try {
		if (response && response.results && response.results[0] && response.results[0].tool_calls && response.results[0].tool_calls.length) return true;
		if (response && response.choices && response.choices[0] && response.choices[0].message && response.choices[0].message.tool_calls && response.choices[0].message.tool_calls.length) return true;
		if (response && response.message && response.message.tool_calls && response.message.tool_calls.length) return true;
		if (response && response.tool_calls && response.tool_calls.length) return true;
	} catch (e) {}
	return false;
}

function context_management_is_safe_turn_boundary() {
	return !pending_response_id && !poll_in_progress && !toolcall_waiting_approve &&
		!context_management_turn_continuation && !context_management_has_tool_calls(last_response_obj);
}

function context_management_build_snapshot() {
	const messages = [];
	if (current_memory) messages.push({ role: "persistent_memory", content: String(current_memory) });
	if (current_anote) messages.push({ role: "authors_note", content: String(current_anote) });
	if (personal_notes) messages.push({ role: "personal_notes", content: String(personal_notes) });
	if (current_wi && current_wi.length) messages.push({ role: "world_information", content: JSON.stringify(current_wi) });
	if (documentdb_data) messages.push({ role: "document_database", content: String(documentdb_data) });
	if (gametext_arr && gametext_arr.length) {
		messages.push({ role: "conversation_transcript", content: gametext_arr.map((entry, index) => "[ENTRY " + index + "]\n" + String(entry)).join("\n\n") });
	}
	if (alt_gametext_branches && alt_gametext_branches.length) {
		messages.push({ role: "alternative_conversation_branches", content: JSON.stringify(alt_gametext_branches) });
	}
	return {
		schema_version: 1,
		lite_version: LITEVER,
		session_id: context_management_get_session_id(),
		metadata: {
			mode: localsettings.opmode,
			chat_name: localsettings.chatname,
			chat_opponent: localsettings.chatopponent,
			created_at: new Date().toISOString(),
			message_count: gametext_arr ? gametext_arr.length : 0,
			resume_required: context_management_resume_required,
			pending_user_request: context_management_pending_user_request
		},
		messages: messages
	};
}

async function context_management_apply_rollover(meta, checkpointState) {
	if (!meta || !meta.new_session_id || !checkpointState) throw new Error("Rollover is missing its verified checkpoint or new session ID");
	// Re-verify both copies immediately before destructive session replacement.
	await context_management_read_verified(meta.archive_key, meta.archive_sha256);
	await context_management_read_verified(meta.checkpoint_key, meta.checkpoint_sha256);

	const oldSessionId = meta.session_id;
	const newSessionId = meta.new_session_id;
	context_management_session_id = newSessionId;
	try { sessionStorage.setItem("koboldcpp_context_session_id", newSessionId); } catch (e) {}

	// This is intentionally the first destructive operation, after both local
	// archive and compacted state have been read back and hash-verified.
	restart_new_game(false, false);
	current_memory = "[Compacted conversation continuity state. Preserve verified facts, decisions, constraints, completed work, unresolved questions, and pending tasks. Follow resume_instruction and pending_user_request if present.]\n\n" + JSON.stringify(checkpointState, null, 2);
	render_gametext(true);
	update_for_sidepanel();

	let resumePrompt = "";
	if (meta.resume_required) {
		const pendingRequest = String(meta.pending_user_request || checkpointState.pending_user_request || "").trim();
		const resumeInstruction = String(checkpointState.resume_instruction || "Continue the interrupted task from the compacted state in Memory. Do not repeat completed work.").trim();
		resumePrompt = pendingRequest ? resumeInstruction + "\n\nPending user request:\n" + pendingRequest : resumeInstruction;
	}
	if (resumePrompt) {
		await context_management_store_verified(context_management_resume_prompt_key_prefix + newSessionId, resumePrompt);
	}

	// The original archive remains stored under its independent key. Removing
	// only the transient transaction record is safe after reset and restore.
	await indexeddb_save(context_management_pending_key(oldSessionId), "", true);
	try { sessionStorage.removeItem("koboldcpp_context_pending_old_session"); } catch (e) {}
	context_management_pending = false;
	context_management_resume_required = false;
	context_management_pending_user_request = "";
	console.info("Context maintenance completed. The original session archive and compacted state were verified before rollover.");

	if (resumePrompt) {
		const resumeKey = context_management_resume_prompt_key_prefix + newSessionId;
		setTimeout(async () => {
			try {
				const savedPrompt = await indexeddb_load(resumeKey, null);
				if (typeof savedPrompt === "string" && savedPrompt) {
					// Mark at-most-once dispatch before submitting to avoid duplicate
					// work after a browser crash between send and local acknowledgement.
					await indexeddb_save(resumeKey, "", true);
					submit_generation(savedPrompt);
				}
			} catch (error) {
				console.error("Automatic resume could not be submitted. The compacted state remains in Memory.", error);
				msgbox("The conversation was compacted successfully, but automatic continuation could not be submitted. Your work remains in Memory.", "Context Maintenance");
			}
		}, 500);
	} else {
		msgbox("The conversation was archived, compacted, verified, and moved to a fresh session. Your work is preserved in Memory.", "Context Maintenance Complete");
	}
}

async function context_management_finish_rollover(meta, checkpointState) {
	try { sessionStorage.setItem("koboldcpp_context_pending_old_session", meta.session_id); } catch (e) {}
	const rollover = await context_management_request("POST", "rollover", { ticket: meta.ticket }, meta.session_id);
	if (!rollover || rollover.status !== "rollover_authorized" || !rollover.session_id) throw new Error("Backend did not authorize session rollover");
	meta.new_session_id = rollover.session_id;
	meta.stage = "rollover_authorized";
	await context_management_save_pending(meta);
	await context_management_apply_rollover(meta, checkpointState);
}

async function context_management_run(status, forceResume = false) {
	if (context_management_maintenance_in_progress || !context_management_backend_available() || !context_management_supported) return;
	// A persisted transaction must be recoverable even if the user disabled
	// new automatic maintenance after a browser/server interruption.
	const recoverySessionId = context_management_get_session_id();
	const existingTransaction = await context_management_load_pending(recoverySessionId);
	if (!localsettings.context_management_enabled && !forceResume && !existingTransaction) return;
	if (!context_management_is_safe_turn_boundary()) {
		context_management_pending = true;
		if (!context_management_pending_timer) context_management_pending_timer = setTimeout(() => {
			context_management_pending_timer = null;
			context_management_poll(forceResume);
		}, 750);
		return;
	}
	context_management_maintenance_in_progress = true;
	context_management_pending = false;
	const sessionId = context_management_get_session_id();
	let meta = null;
	try {
		meta = await context_management_load_pending(sessionId);
		if (!meta) meta = { session_id: sessionId, stage: "new", created_at: new Date().toISOString(), resume_required: !!forceResume, pending_user_request: context_management_pending_user_request, policy: context_management_get_config() };
		if (!meta.pending_user_request && context_management_pending_user_request) meta.pending_user_request = context_management_pending_user_request;
		if (meta.session_id !== sessionId) throw new Error("Pending maintenance record belongs to another session");
		meta.resume_required = !!(meta.resume_required || forceResume);
		// Once a transaction has started, complete or recover it using the policy
		// captured at transaction start; never strand a half-finished rollover
		// merely because settings were toggled off in another tab.
		if (!meta.policy) meta.policy = context_management_get_config();
		meta.policy.enabled = true;
		await context_management_request("POST", "configure", { config: meta.policy }, sessionId);

		if (meta.stage === "rollover_authorized" && meta.new_session_id && meta.checkpoint_key) {
			const saved = await context_management_read_verified(meta.checkpoint_key, meta.checkpoint_sha256);
			await context_management_apply_rollover(meta, saved.value);
			return;
		}

		const currentStatus = status || await context_management_request("GET", "status", null, sessionId);
		if (currentStatus.state === "archived" || currentStatus.state === "rollover_ready") {
			if (!meta.ticket) throw new Error("Backend reports a completed maintenance state but no recovery ticket is available");
			const saved = await context_management_read_verified(meta.checkpoint_key, meta.checkpoint_sha256);
			await context_management_finish_rollover(meta, saved.value);
			return;
		}

		if (currentStatus.state === "maintenance" && !meta.ticket) {
			throw new Error("Backend reports maintenance in progress but the local transaction ticket is missing. The original conversation was retained.");
		}
		if (currentStatus.state !== "maintenance") {
			// If the backend restarted, its in-memory state is new. A locally
			// persisted transaction can safely start a fresh ticket and replay
			// its verified archive/checkpoint records.
			const forceBegin = currentStatus.state === "normal" && !!meta;
			const started = await context_management_request("POST", "begin", {
				force: forceBegin,
				context_limit: context_management_get_context_limit()
			}, sessionId);
			if (!started || !started.ticket) throw new Error("Backend did not return a maintenance ticket");
			meta.ticket = started.ticket;
			meta.stage = "maintenance_started";
			await context_management_save_pending(meta);
		}

		if (!meta.archive_key) {
			const fullArchive = {
				kind: "koboldai-lite-full-session-archive",
				version: 1,
				archived_at: new Date().toISOString(),
				session_id: sessionId,
				savefile: generate_savefile(true, true, true)
			};
			const key = "context_archive_" + sessionId + "_" + Date.now();
			const archive = await context_management_store_verified(key, fullArchive);
			meta.archive_key = archive.ref;
			meta.archive_sha256 = archive.sha256;
			meta.stage = "archive_saved";
			await context_management_save_pending(meta);
		}
		const archive = await context_management_read_verified(meta.archive_key, meta.archive_sha256);
		await context_management_request("POST", "archive", {
			ticket: meta.ticket,
			archive_ref: meta.archive_key,
			archive_sha256: archive.sha256,
			verified: true
		}, sessionId);
		meta.stage = "archive_verified";
		await context_management_save_pending(meta);

		let compactedState;
		if (meta.checkpoint_key) {
			const saved = await context_management_read_verified(meta.checkpoint_key, meta.checkpoint_sha256);
			compactedState = saved.value;
		} else {
			const compacted = await context_management_request("POST", "compact", {
				ticket: meta.ticket,
				snapshot: context_management_build_snapshot()
			}, sessionId);
			if (!compacted || compacted.status !== "compacted" || !compacted.compacted_state) throw new Error("Backend compaction did not return a structured state");
			compactedState = compacted.compacted_state;
			// The deferred user request is captured verbatim by Lite. Do not rely
			// on model summarization to reconstruct or paraphrase this instruction.
			if (meta.resume_required && meta.pending_user_request) {
				compactedState.pending_user_request = meta.pending_user_request;
				if (!compactedState.resume_instruction) compactedState.resume_instruction = "Continue the pending user request below using the compacted state in Memory. Do not repeat completed work.";
			}
			const key = "context_checkpoint_" + sessionId + "_" + Date.now();
			const checkpoint = await context_management_store_verified(key, compactedState);
			meta.checkpoint_key = checkpoint.ref;
			meta.checkpoint_sha256 = checkpoint.sha256;
			meta.stage = "checkpoint_saved";
			await context_management_save_pending(meta);
		}

		const checkpoint = await context_management_read_verified(meta.checkpoint_key, meta.checkpoint_sha256);
		await context_management_request("POST", "checkpoint", {
			ticket: meta.ticket,
			checkpoint_ref: meta.checkpoint_key,
			checkpoint_sha256: checkpoint.sha256,
			verified: true
		}, sessionId);
		await context_management_request("POST", "complete", { ticket: meta.ticket }, sessionId);
		meta.stage = "rollover_ready";
		await context_management_save_pending(meta);
		await context_management_finish_rollover(meta, checkpoint.value);
	} catch (error) {
		console.error("Automatic context maintenance failed; the original conversation was retained.", error);
		if (meta && meta.ticket && meta.stage !== "rollover_ready" && meta.stage !== "rollover_authorized") {
			try { await context_management_request("POST", "fail", { ticket: meta.ticket, reason: String(error.message || error) }, meta.session_id); }
			catch (failError) { console.warn("Could not mark maintenance as failed:", failError); }
		}
		msgbox("Automatic context maintenance could not complete. The existing conversation was not reset. Any verified archive or checkpoint remains in browser storage. Error: " + String(error.message || error), "Context Maintenance Failed");
	} finally {
		context_management_maintenance_in_progress = false;
	}
}

async function context_management_poll(forceResume = false) {
	if (!context_management_backend_available() || !context_management_supported || context_management_poll_in_progress || context_management_maintenance_in_progress) return;
	if (!localsettings.context_management_enabled && !forceResume) {
		const currentMeta = await context_management_load_pending(context_management_get_session_id());
		if (!currentMeta) return;
	}
	if (context_management_has_tool_calls(last_response_obj)) return;
	context_management_poll_in_progress = true;
	try {
		const status = await context_management_request("GET", "status");
		context_management_last_status = status;
		if (["maintenance_due", "critical", "maintenance_failed", "maintenance", "rollover_ready", "archived"].includes(status.state)) {
			context_management_pending = true;
			if (context_management_is_safe_turn_boundary()) context_management_run(status, forceResume);
			else if (!context_management_pending_timer) context_management_pending_timer = setTimeout(() => {
				context_management_pending_timer = null;
				context_management_poll(forceResume);
			}, 750);
		} else if (forceResume) {
			context_management_run(status, true);
		}
	} catch (error) {
		if (!String(error.message || error).includes("HTTP 404")) console.debug("Context-management status unavailable:", error);
	} finally {
		context_management_poll_in_progress = false;
	}
}

function context_management_handle_required() {
	context_management_resume_required = true;
	// The backend rejected the next generation before it began. Any prior tool
	// calls are already represented in the transcript; there is no live tool
	// invocation to wait for now. Clear only transient turn markers, not history.
	context_management_turn_continuation = false;
	last_response_obj = null;
	try { clear_poll_flags(); } catch (e) {}
	// Do not lose the 409-triggered maintenance request if a periodic status poll
	// is already in flight. Retry after that poll releases its guard.
	if (context_management_required_timer) return;
	const scheduleRequiredPoll = () => {
		context_management_required_timer = null;
		if (context_management_maintenance_in_progress) return;
		if (context_management_poll_in_progress) {
			context_management_required_timer = setTimeout(scheduleRequiredPoll, 100);
			return;
		}
		context_management_poll(true);
	};
	context_management_required_timer = setTimeout(scheduleRequiredPoll, 0);
}

async function context_management_startup_recovery() {
	if (!context_management_backend_available()) return;
	try {
		await context_management_check_capabilities();
		if (!context_management_supported) return;

		// If a completed rollover was interrupted after reset, resume dispatch
		// from the new session's compacted Memory using the stored one-shot key.
		const sid = context_management_get_session_id();
		const resumeKey = context_management_resume_prompt_key_prefix + sid;
		const resumePrompt = await indexeddb_load(resumeKey, null);
		if (typeof resumePrompt === "string" && resumePrompt) {
			await indexeddb_save(resumeKey, "", true);
			setTimeout(() => submit_generation(resumePrompt), 500);
			return;
		}

		let pendingOld = null;
		try { pendingOld = sessionStorage.getItem("koboldcpp_context_pending_old_session"); } catch (e) {}
		if (pendingOld) {
			context_management_session_id = pendingOld;
			const meta = await context_management_load_pending(pendingOld);
			if (meta) {
				const status = await context_management_request("GET", "status", null, pendingOld);
				context_management_run(status, !!meta.resume_required);
				return;
			}
		}
		const currentSession = context_management_get_session_id();
		const meta = await context_management_load_pending(currentSession);
		if (meta) {
			const status = await context_management_request("GET", "status", null, currentSession);
			context_management_run(status, !!meta.resume_required);
			return;
		}
		await context_management_sync_config();
		context_management_poll(false);
	} catch (error) {
		console.warn("Context-management startup recovery was not completed; no session data was reset.", error);
	}
}
