var context_management_continuity_cache = null;
var context_management_continuity_session_id = "";
var context_management_continuity_write = Promise.resolve();
var context_management_continuity_failure = null;
var context_management_active_task_id = "";
var context_management_last_request_capture = { task_id: "", text: "", at: 0, response_seen: false };

function context_management_continuity_key(sessionId) {
	return "context_continuity_ledger_" + String(sessionId || context_management_get_session_id());
}

function context_management_new_continuity_id(prefix) {
	let randomPart = "";
	try { randomPart = window.crypto && typeof window.crypto.randomUUID === "function" ? window.crypto.randomUUID().replace(/-/g, "") : ""; } catch (e) {}
	if (!randomPart) randomPart = Date.now().toString(36) + Math.random().toString(36).slice(2);
	return String(prefix || "id") + "_" + randomPart;
}

async function context_management_load_continuity_ledger(sessionId) {
	const sid = String(sessionId || context_management_get_session_id());
	if (context_management_continuity_cache && context_management_continuity_session_id === sid) return context_management_continuity_cache;
	const key = context_management_continuity_key(sid);
	let serialized = null;
	try { serialized = await indexeddb_load(key, null); }
	catch (error) {
		// IndexedDB is authoritative. Do not treat a read failure as an empty
		// ledger and accidentally overwrite recoverable task history.
		throw new Error("Could not read the continuity ledger from IndexedDB; refusing to continue: " + error.message);
	}
	if (!serialized) {
		try { serialized = sessionStorage.getItem(key); } catch (e) {}
	}
	let ledger = null;
	if (typeof serialized === "string" && serialized) {
		try { ledger = JSON.parse(serialized); }
		catch (error) { throw new Error("Continuity ledger is corrupt; original conversation archive remains available."); }
	}
	if (!ledger) {
		ledger = { schema_version: 1, conversation_id: sid, revision: 0, active_task_id: "", tasks: [], topics: [] };
	}
	if (ledger.schema_version !== 1 || !Array.isArray(ledger.tasks)) throw new Error("Unsupported or invalid continuity ledger schema; refusing to overwrite it.");
	if (!ledger.conversation_id) ledger.conversation_id = sid;
	context_management_continuity_cache = ledger;
	context_management_continuity_session_id = sid;
	context_management_active_task_id = String(ledger.active_task_id || context_management_active_task_id || "");
	return ledger;
}

async function context_management_save_continuity_ledger(sessionId, ledger) {
	const sid = String(sessionId || context_management_get_session_id());
	ledger.revision = Number(ledger.revision || 0) + 1;
	const serialized = JSON.stringify(ledger);
	const key = context_management_continuity_key(sid);
	await indexeddb_save(key, serialized, true);
	const readback = await indexeddb_load(key, null);
	if (readback !== serialized) throw new Error("Continuity ledger failed IndexedDB read-back verification.");
	try { sessionStorage.setItem(key, serialized); } catch (e) {}
	context_management_continuity_cache = ledger;
	context_management_continuity_session_id = sid;
	return ledger;
}

function context_management_queue_continuity_update(sessionId, updater) {
	const sid = String(sessionId || context_management_get_session_id());
	if (context_management_continuity_failure) return Promise.reject(context_management_continuity_failure);
	const operation = context_management_continuity_write.then(async () => {
		const ledger = await context_management_load_continuity_ledger(sid);
		await updater(ledger);
		await context_management_save_continuity_ledger(sid, ledger);
	});
	context_management_continuity_write = operation.catch(error => {
		// A failed write makes the task ledger untrustworthy for this page
		// lifetime. Fail closed instead of allowing later events to hide it.
		context_management_continuity_failure = error;
		throw error;
	});
	return context_management_continuity_write;
}

function context_management_record_user_request(requestText) {
	// Preserve the exact submitted text, including leading/trailing whitespace.
	// Whitespace-only submissions are not tasks.
	const request = String(requestText || "");
	if (!request.trim()) return Promise.resolve(null);
	const sid = context_management_get_session_id();
	const existingId = context_management_active_task_id;
	const cached = context_management_continuity_cache && context_management_continuity_session_id === sid
		? context_management_continuity_cache.tasks.find(task => task.task_id === existingId) : null;
	// Repeated prepare/dispatch wrappers may see the same explicit input before
	// the first response arrives. Deduplicate only inside a short capture window;
	// a later identical user request is a new independent task.
	const nowMs = Date.now();
	const recentCapture = context_management_last_request_capture;
	if (recentCapture && recentCapture.text === request && recentCapture.task_id &&
		!recentCapture.response_seen && (nowMs - recentCapture.at) < 10000) {
		return Promise.resolve(recentCapture.task_id);
	}
	if (cached && cached.request && cached.request.content === request &&
		(!cached.events || cached.events.length === 0) && (!cached.response || !cached.response.summary) &&
		(Date.now() - Date.parse(cached.updated_at || cached.created_at || 0)) < 10000) return Promise.resolve(existingId);
	const taskId = context_management_new_continuity_id("task");
	context_management_active_task_id = taskId;
	context_management_last_request_capture = { task_id: taskId, text: request, at: nowMs, response_seen: false };
	const now = new Date().toISOString();
	const task = {
		task_id: taskId,
		created_at: now,
		updated_at: now,
		task_state: "unassessed",
		request: {
			representation: "verbatim",
			content: request,
			archive_ref: "conversation:" + (cached && context_management_continuity_cache.conversation_id || sid) + ":task:" + taskId + ":request"
		},
		response: null,
		events: [],
		related_task_ids: []
	};
	return context_management_queue_continuity_update(sid, async ledger => {
		if (!ledger.tasks.some(item => item.task_id === taskId)) ledger.tasks.push(task);
		ledger.active_task_id = taskId;
	}).then(() => taskId).catch(error => {
		console.error("[ACM] Could not persist the user request in the continuity ledger:", error);
		throw error;
	});
}

function context_management_sanitize_continuity_value(value, keyName = "", depth = 0) {
	if (depth > 24) return "[Nested content omitted from continuity ledger; preserved in original archive]";
	if (typeof value === "string") {
		if (/^data:(image|audio|video)\//i.test(value)) return "[Media payload omitted from continuity ledger; preserved in original archive]";
		if (/base64|payload|binary/i.test(keyName) && value.length > 512) return "[Binary payload omitted from continuity ledger; preserved in original archive]";
		return value;
	}
	if (Array.isArray(value)) return value.map(item => context_management_sanitize_continuity_value(item, keyName, depth + 1));
	if (value && typeof value === "object") {
		const output = {};
		for (const [key, nested] of Object.entries(value)) output[key] = context_management_sanitize_continuity_value(nested, key, depth + 1);
		return output;
	}
	return value;
}

function context_management_record_task_event(kind, content, metadata) {
	const taskId = context_management_active_task_id;
	if (!taskId) return Promise.resolve(false);
	if (String(kind) === "assistant_response" || String(kind) === "tool_call" || String(kind) === "tool_result") {
		if (context_management_last_request_capture && context_management_last_request_capture.task_id === taskId) context_management_last_request_capture.response_seen = true;
	}
	const sid = context_management_get_session_id();
	let serializedContent = content;
	if (typeof serializedContent === "string") {
		// Tool result payloads are sometimes JSON strings; sanitize embedded
		// media/base64 while retaining the textual result and identifiers.
		try { serializedContent = JSON.stringify(context_management_sanitize_continuity_value(JSON.parse(serializedContent))); }
		catch (e) { /* Keep ordinary assistant prose verbatim. */ }
	} else {
		try { serializedContent = JSON.stringify(context_management_sanitize_continuity_value(serializedContent)); }
		catch (e) { serializedContent = String(serializedContent); }
	}
	serializedContent = String(serializedContent || "");
	if (!serializedContent.trim()) return Promise.resolve(false);
	const event = {
		event_id: context_management_new_continuity_id("event"),
		kind: String(kind || "response"),
		content: serializedContent,
		created_at: new Date().toISOString(),
		metadata: metadata && typeof metadata === "object" ? metadata : {}
	};
	return context_management_queue_continuity_update(sid, async ledger => {
		const task = ledger.tasks.find(item => item.task_id === taskId);
		if (!task) throw new Error("Active task " + taskId + " is missing from the continuity ledger.");
		if (!Array.isArray(task.events)) task.events = [];
		task.events.push(event);
		task.updated_at = event.created_at;
		ledger.active_task_id = taskId;
	}).then(() => true).catch(error => {
		console.error("[ACM] Could not persist task event " + kind + ":", error);
		throw error;
	});
}

async function context_management_get_continuity_ledger(sessionId) {
	const sid = String(sessionId || context_management_get_session_id());
	// Do not build a checkpoint after a failed ledger write. Failing closed here
	// prevents an IndexedDB quota/write error from silently dropping a request.
	if (context_management_continuity_failure) throw new Error("Continuity-ledger persistence previously failed; refusing to create a checkpoint: " + context_management_continuity_failure.message);
	await context_management_continuity_write;
	const ledger = await context_management_load_continuity_ledger(sid);
	// Legacy sessions may have a pending request captured before ledger v7 was
	// installed. Recover it as a separate request record before snapshotting.
	const pending = String(context_management_pending_user_request || "").trim();
	if (pending && !ledger.tasks.some(task => task.request && task.request.content === pending)) {
		let taskId = context_management_active_task_id;
		if (!taskId || ledger.tasks.some(task => task.task_id === taskId)) taskId = context_management_new_continuity_id("task");
		context_management_active_task_id = taskId;
		ledger.tasks.push({
			task_id: taskId,
			created_at: new Date().toISOString(),
			updated_at: new Date().toISOString(),
			task_state: "unassessed",
			request: { representation: "verbatim", content: pending, archive_ref: "conversation:" + ledger.conversation_id + ":task:" + taskId + ":request" },
			response: null,
			events: [],
			related_task_ids: []
		});
		ledger.active_task_id = taskId;
		await context_management_save_continuity_ledger(sid, ledger);
	}
	return ledger;
}
