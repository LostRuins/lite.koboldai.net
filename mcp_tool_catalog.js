/*
 * ACM — standalone MCP tool catalog cache for KoboldAI Lite.
 *
 * The catalog is stored in a dedicated IndexedDB key, separate from the chat,
 * conversation continuity ledger, and compacted Memory. It contains tool schemas
 * and non-secret provider identity only; credentials remain in the existing
 * provider settings object and are reattached at runtime.
 *
 * Discovery policy:
 *   - Empty/new provider cache: discover only when a required capability lookup misses cache.
 *   - Normal generation and ACM rollover: use cached definitions; no tools/list.
 *   - User presses Connect / Refresh All: explicit full refresh.
 *   - Model calls the local resolver because a required tool is missing: search
 *     cache first, then refresh only the relevant provider(s), at most once for
 *     the same missing query and catalog revision.
 *   - Cached tool gets an explicit unknown-tool error: refresh that provider,
 *     never replay the potentially side-effecting call automatically.
 */
const MCP_CATALOG_STORAGE_KEY = "mcp_tool_catalog";
const MCP_CATALOG_LEGACY_STORAGE_KEY = "mcp_tool_catalog_v8";
const MCP_CATALOG_SCHEMA_FORMAT = 1;
const MCP_CATALOG_RESOLVER_NAME = "koboldai_internal_mcp_catalog_resolve";
// Keep schemas out of prompt payloads when a provider catalog is unusually
// large. Small catalogs remain fully exposed; large catalogs are relevance-
// filtered against the current prompt, with the local resolver always present.
const MCP_CATALOG_MAX_EXPOSED_TOOLS_DEFAULT = 32;
const MCP_CATALOG_MAX_SCHEMA_CHARS_DEFAULT = 40000;
const MCP_CATALOG_TASK_TEXT_CHARS_DEFAULT = 12000;
var mcp_tool_catalog_data = null;
var mcp_tool_catalog_loaded = false;
var mcp_tool_catalog_load_promise = null;
var mcp_tool_catalog_hydrated = false;
var mcp_tool_catalog_hydrate_promise = null;
var mcp_tool_catalog_write = Promise.resolve();
var mcp_tool_catalog_last_error = "";

function MCPToolCatalogSettingNumber(name, fallback, minimum, maximum) {
	const raw = Number(localsettings && localsettings[name]);
	if (!Number.isFinite(raw)) return fallback;
	return Math.max(minimum, Math.min(maximum, Math.floor(raw)));
}
function MCPToolCatalogEnabled() {
	return !!(localsettings && localsettings.mcp_tool_catalog_enabled !== false);
}

function MCPToolCatalogSchemaInjectionEnabled() {
	return !!(localsettings && localsettings.mcp_tool_catalog_inject_cached_schemas === true);
}
function MCPToolCatalogSchemaInjectionInstruction() {
	return MCPToolCatalogSchemaInjectionEnabled()
		? "Cached MCP function-schema injection is enabled. Enabled definitions from the current local provider cache may be exposed according to the configured tool-count and schema-size limits; larger catalogs are relevance-filtered against recent prompt text."
		: "Cached MCP function-schema injection is disabled. Provider definitions remain in the local cache but are not exposed to model generations. Enable 'Inject cached MCP function definitions' in Lite settings to expose relevant cached definitions.";
}
function MCPToolCatalogResolveInstruction(forceRefresh, cachePersisted, hasEnabledMatch, hasMatch, exactName) {
	if (hasMatch && !hasEnabledMatch && exactName) return "The requested tool exists but is disabled in user settings. Do not invoke it; enable the tool first.";
	if (forceRefresh) return (cachePersisted ? "The MCP catalog refresh completed and was persisted. " : "The MCP catalog refresh completed for this session, but IndexedDB persistence failed. ") + MCPToolCatalogSchemaInjectionInstruction() + " No provider operation was executed by the refresh itself.";
	if (hasEnabledMatch) return "A matching tool was found in the cached catalog. " + MCPToolCatalogSchemaInjectionInstruction() + " Invoke a provider tool only when its actual structured definition is exposed to the current generation.";
	return "No matching cached tool definition was found. Do not invent a tool name or simulate execution.";
}
function MCPToolCatalogAutoDiscoverEnabled() {
	return MCPToolCatalogEnabled() && !!(localsettings && localsettings.mcp_tool_catalog_discover_missing !== false);
}
function MCPToolCatalogUpdateSettingsUI() {
	const enabled = !!document.getElementById("mcp_tool_catalog_enabled")?.checked;
	for (const id of ["mcp_tool_catalog_discover_missing", "mcp_tool_catalog_max_exposed_tools", "mcp_tool_catalog_max_schema_chars", "mcp_tool_catalog_task_text_chars", "mcp_tool_catalog_max_discovery_pages"]) {
		const control = document.getElementById(id);
		if (control) control.disabled = !enabled;
	}
	MCPToolCatalogRenderSettingsStatus();
}
function MCPToolCatalogRenderSettingsStatus() {
	const target = document.getElementById("mcp_tool_catalog_status");
	if (!target) return;
	const status = MCPToolCatalogStatus();
	const state = status.enabled ? "Enabled" : "Disabled (legacy settings cache remains available)";
	const detail = status.provider_count + " providers · " + status.tool_count + " cached tools";
	target.textContent = "Persistent catalog: " + state + " · " + detail + (status.cache_error ? " · Cache warning: " + status.cache_error : "");
}

function MCPToolCatalogClone(value) {
	return value == null ? value : JSON.parse(JSON.stringify(value));
}

function MCPToolCatalogProviderIdentity(url) {
	if (url === "custom_tools") return "custom_tools";
	try {
		const parsed = new URL(String(url));
		parsed.username = "";
		parsed.password = "";
		parsed.hash = "";
		// Keep non-secret query parameters because they can distinguish tenants or
		// MCP endpoints; exclude common credential-bearing parameter names.
		const safeParams = [...parsed.searchParams.entries()]
			.filter(([key]) => !/(?:api[_-]?key|token|secret|auth|password|credential|signature|sig)/i.test(key))
			.sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]));
		parsed.search = "";
		for (const [key, value] of safeParams) parsed.searchParams.append(key, value);
		return (parsed.origin + parsed.pathname + parsed.search).replace(/\/+$/, "");
	} catch (e) {
		return String(url || "").split(/[?#]/, 1)[0].trim().replace(/\/+$/, "");
	}
}

function MCPToolCatalogHash(value) {
	// FNV-1a 32-bit, used only for stable local identifiers/aliases, not security.
	let hash = 0x811c9dc5;
	const text = String(value || "");
	for (let i = 0; i < text.length; ++i) {
		hash ^= text.charCodeAt(i);
		hash = Math.imul(hash, 0x01000193);
	}
	return (hash >>> 0).toString(16).padStart(8, "0");
}

function MCPToolCatalogProviderId(url) {
	return "mcp_" + MCPToolCatalogHash(MCPToolCatalogProviderIdentity(url));
}

function MCPToolCatalogToolOriginalName(tool) {
	return String((tool && tool._mcp && tool._mcp.original_name) || (tool && tool.function && tool.function.name) || "");
}

function MCPToolCatalogSanitizeToolForCatalog(tool) {
	const clone = MCPToolCatalogClone(tool || {});
	if (!clone || typeof clone !== "object" || !clone.function) return null;
	// Preserve input/output JSON Schemas exactly: a schema can legitimately
	// define a user-supplied parameter named api_key/password, which is not the
	// provider's own credential. Strip secrets only from provider-side metadata.
	function stripMetadata(value) {
		if (Array.isArray(value)) return value.map(stripMetadata);
		if (typeof value === "string" && /^https?:\/\//i.test(value)) {
			try {
				const url = new URL(value);
				url.username = ""; url.password = ""; url.hash = "";
				for (const key of [...url.searchParams.keys()]) {
					if (/(?:api[_-]?key|token|secret|auth|password|credential|signature|sig)/i.test(key)) url.searchParams.delete(key);
				}
				return url.toString();
			} catch (e) { return value; }
		}
		if (!value || typeof value !== "object") return value;
		const out = {};
		for (const [key, nested] of Object.entries(value)) {
			if (/(?:api[_-]?key|authorization|access[_-]?token|refresh[_-]?token|password|secret|credential|cookie|bearer)/i.test(key)) continue;
			out[key] = stripMetadata(nested);
		}
		return out;
	}
	const mcp = clone._mcp || {};
	return {
		type: clone.type || "function",
		function: MCPToolCatalogClone(clone.function),
		_mcp: {
			original_name: String(mcp.original_name || clone.function.name || ""),
			title: String(mcp.title || ""),
			input_schema: MCPToolCatalogClone(mcp.input_schema || clone.function.parameters || { type: "object", properties: {} }),
			output_schema: MCPToolCatalogClone(mcp.output_schema || null),
			annotations: stripMetadata(mcp.annotations || {}),
			meta: stripMetadata(mcp.meta || {})
		}
	};
}

function MCPToolCatalogSignature(providers) {
	const parts = [];
	const configured = (typeof parseMcpUrls === "function") ? (parseMcpUrls() || {}) : {};
	const all = new Map(Object.entries(providers || {}));
	// Include newly configured but not-yet-cached providers so a previous
	// negative lookup cannot suppress the one discovery needed for a new server.
	for (const [url, config] of Object.entries(configured)) if (!all.has(url)) all.set(url, { tools: [], discovery_status: "unscanned", last_discovered_at: 0, apikey: config && config.apikey || null });
	for (const [url, entry] of [...all.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
		const toolNames = (Array.isArray(entry.tools) ? entry.tools : []).map(MCPToolCatalogToolOriginalName).sort().join(",");
		parts.push(MCPToolCatalogProviderId(url) + ":" + String(entry.last_discovered_at || 0) + ":" + String(entry.discovery_status || "unscanned") + ":" + MCPToolCatalogHash(toolNames));
	}
	return MCPToolCatalogHash(parts.join("|"));
}

function MCPToolCatalogCurrentProviders() {
	if (typeof localsettings !== "undefined" && localsettings.cached_mcp_tools && Object.keys(localsettings.cached_mcp_tools).length) {
		return localsettings.cached_mcp_tools;
	}
	return pending_cached_mcp_tools || {};
}

function MCPToolCatalogSaveCatalog(providers, options) {
	options = options || {};
	if (!MCPToolCatalogEnabled() && options.force !== true) return Promise.resolve({ disabled: true, providers: {} });
	const source = providers || MCPToolCatalogCurrentProviders();
	const safeProviders = {};
	for (const [url, entry] of Object.entries(source)) {
		const identity = MCPToolCatalogProviderIdentity(url);
		const providerId = MCPToolCatalogProviderId(url);
		safeProviders[providerId] = {
			provider_id: providerId,
			server_identity: identity,
			discovery_status: String(entry.discovery_status || (Array.isArray(entry.tools) ? "complete" : "unscanned")),
			last_discovered_at: Number(entry.last_discovered_at || 0),
			last_error: String(entry.last_error || ""),
			tools: Array.isArray(entry.tools) ? entry.tools.map(MCPToolCatalogSanitizeToolForCatalog).filter(Boolean) : []
		};
	}
	const payload = {
		schema_version: MCP_CATALOG_SCHEMA_FORMAT,
		catalog_revision: Number((mcp_tool_catalog_data && mcp_tool_catalog_data.catalog_revision) || 0) + 1,
		updated_at: Date.now(),
		providers: safeProviders,
		missing_lookups: (mcp_tool_catalog_data && mcp_tool_catalog_data.missing_lookups) || {}
	};
	const serialized = JSON.stringify(payload);
	// Keep the queue usable after an individual failed write. The caller of the
	// failed operation still receives its rejection, but later explicit refreshes
	// or provider updates must be allowed to retry persistence.
	const operation = mcp_tool_catalog_write.catch(() => undefined).then(async () => {
		await indexeddb_save(MCP_CATALOG_STORAGE_KEY, serialized, true);
		const readback = await indexeddb_load(MCP_CATALOG_STORAGE_KEY, null);
		if (readback !== serialized) throw new Error("MCP tool catalog failed IndexedDB read-back verification.");
		mcp_tool_catalog_data = payload;
		mcp_tool_catalog_loaded = true;
		mcp_tool_catalog_last_error = "";
		return payload;
	});
	mcp_tool_catalog_write = operation.catch(error => {
		mcp_tool_catalog_last_error = error && error.message ? error.message : String(error);
		console.error("[MCP Catalog] Could not persist the independent tool catalog:", error);
		// Resolve the queue tail so a later save can recover. Do not resolve the
		// operation returned to this caller: this caller must still see failure.
		return undefined;
	});
	return operation;
}

async function MCPToolCatalogLoadCatalog() {
	if (mcp_tool_catalog_loaded) return mcp_tool_catalog_data;
	if (mcp_tool_catalog_load_promise) return mcp_tool_catalog_load_promise;
	mcp_tool_catalog_load_promise = (async () => {
		let raw = await indexeddb_load(MCP_CATALOG_STORAGE_KEY, null);
		let migratedLegacyKey = false;
		if (!(typeof raw === "string" && raw)) {
			raw = await indexeddb_load(MCP_CATALOG_LEGACY_STORAGE_KEY, null);
			migratedLegacyKey = typeof raw === "string" && !!raw;
		}
		if (typeof raw === "string" && raw) {
			let parsed = null;
			try { parsed = JSON.parse(raw); }
			catch (error) { throw new Error("MCP tool catalog cache is corrupt; explicit Connect / Refresh All can rebuild it."); }
			if (!parsed || parsed.schema_version !== MCP_CATALOG_SCHEMA_FORMAT || !parsed.providers || typeof parsed.providers !== "object") {
				throw new Error("Unsupported MCP tool catalog cache schema; use explicit Connect / Refresh All to rebuild it.");
			}
			mcp_tool_catalog_data = parsed;
			if (migratedLegacyKey) {
				await indexeddb_save(MCP_CATALOG_STORAGE_KEY, raw, true);
				const migrated = await indexeddb_load(MCP_CATALOG_STORAGE_KEY, null);
				if (migrated !== raw) throw new Error("MCP tool catalog migration failed IndexedDB read-back verification.");
			}
		} else {
			mcp_tool_catalog_data = { schema_version: MCP_CATALOG_SCHEMA_FORMAT, catalog_revision: 0, updated_at: 0, providers: {}, missing_lookups: {} };
		}
		mcp_tool_catalog_loaded = true;
		return mcp_tool_catalog_data;
	})().catch(error => {
		mcp_tool_catalog_last_error = error && error.message ? error.message : String(error);
		throw error;
	}).finally(() => { mcp_tool_catalog_load_promise = null; });
	return mcp_tool_catalog_load_promise;
}

function MCPToolCatalogRebuildToolAliases(providers, previousProviders, disabledNames) {
	const map = providers || {};
	const previous = previousProviders || {};
	const disabled = Array.isArray(disabledNames) ? disabledNames : [];
	const previouslyDisabled = new Set();
	for (const [url, entry] of Object.entries(previous)) {
		for (const tool of (entry && Array.isArray(entry.tools) ? entry.tools : [])) {
			const original = MCPToolCatalogToolOriginalName(tool);
			if (original && disabled.includes(tool.function && tool.function.name)) {
				previouslyDisabled.add(MCPToolCatalogProviderId(url) + "::" + original);
			}
		}
	}
	const counts = {};
	for (const [url, entry] of Object.entries(map)) {
		for (const tool of (entry && Array.isArray(entry.tools) ? entry.tools : [])) {
			const original = MCPToolCatalogToolOriginalName(tool);
			if (!original) continue;
			const key = original.toLowerCase();
			counts[key] = (counts[key] || 0) + 1;
		}
	}
	const newDisabled = [];
	const aliases = new Set();
	for (const [url, entry] of Object.entries(map)) {
		if (!entry || !Array.isArray(entry.tools)) continue;
		const providerId = MCPToolCatalogProviderId(url);
		const identity = MCPToolCatalogProviderIdentity(url);
		for (const tool of entry.tools) {
			if (!tool || !tool.function) continue;
			const original = MCPToolCatalogToolOriginalName(tool);
			if (!original) continue;
			let alias = original;
			if ((counts[original.toLowerCase()] || 0) > 1 || !/^[A-Za-z0-9_-]{1,64}$/.test(original)) {
				const clean = original.replace(/[^A-Za-z0-9_-]+/g, "_").replace(/^[_-]+/, "").slice(0, 26) || "tool";
				alias = "mcp_" + MCPToolCatalogHash(identity) + "_" + clean + "_" + MCPToolCatalogHash(providerId + "::" + original).slice(0, 6);
				alias = alias.slice(0, 64);
			}
			if (aliases.has(alias)) {
				alias = ("mcp_" + MCPToolCatalogHash(identity + original + aliases.size) + "_" + original.replace(/[^A-Za-z0-9_-]+/g, "_")).slice(0, 64);
			}
			if (aliases.has(alias)) throw new Error("Could not create a unique MCP tool alias for " + providerId + "::" + original);
			aliases.add(alias);
			tool.function.name = alias;
			tool._mcp = tool._mcp || {};
			tool._mcp.original_name = original;
			tool._mcp.provider_id = providerId;
			tool._mcp.server_identity = identity;
			if (previouslyDisabled.has(providerId + "::" + original) || disabled.includes(alias)) newDisabled.push(alias);
		}
	}
	return newDisabled;
}

async function MCPToolCatalogHydrateFromIndexedDB() {
	if (!MCPToolCatalogEnabled()) {
		mcp_tool_catalog_hydrated = true;
		return MCPToolCatalogCurrentProviders();
	}
	if (mcp_tool_catalog_hydrated) return MCPToolCatalogCurrentProviders();
	if (mcp_tool_catalog_hydrate_promise) return mcp_tool_catalog_hydrate_promise;
	mcp_tool_catalog_hydrate_promise = (async () => {
		try {
			const catalog = await MCPToolCatalogLoadCatalog();
			const configured = (typeof parseMcpUrls === "function") ? parseMcpUrls() : {};
			const previous = MCPToolCatalogCurrentProviders();
			const merged = {};
			for (const [url, config] of Object.entries(configured || {})) {
				const providerId = MCPToolCatalogProviderId(url);
				const cached = catalog.providers[providerId];
				const old = previous[url];
				if (cached && cached.server_identity === MCPToolCatalogProviderIdentity(url)) {
					merged[url] = {
						apikey: config.apikey || null,
						tools: Array.isArray(cached.tools) ? MCPToolCatalogClone(cached.tools) : [],
						discovery_status: cached.discovery_status || "unscanned",
						last_discovered_at: Number(cached.last_discovered_at || 0),
						last_error: String(cached.last_error || "")
					};
				} else if (old) {
					merged[url] = MCPToolCatalogClone(old);
					merged[url].apikey = config.apikey || null;
					merged[url].discovery_status = merged[url].discovery_status || (Array.isArray(merged[url].tools) ? "complete" : "unscanned");
				} else {
					merged[url] = { apikey: config.apikey || null, tools: [], discovery_status: "unscanned", last_discovered_at: 0, last_error: "" };
				}
			}
			// Keep custom tools only when they are still explicitly enabled.
			if (configured && configured.custom_tools && previous.custom_tools && localsettings.custom_tools_AI_enabled) {
				merged.custom_tools = MCPToolCatalogClone(previous.custom_tools);
			}
			const disabled = Array.isArray(localsettings.disabled_mcp_tools) ? localsettings.disabled_mcp_tools.slice() : [];
			const newDisabled = MCPToolCatalogRebuildToolAliases(merged, previous, disabled);
			pending_cached_mcp_tools = merged;
			localsettings.cached_mcp_tools = MCPToolCatalogClone(merged);
			localsettings.disabled_mcp_tools = newDisabled;
			pending_disabled_mcp_tools = newDisabled.slice();
			if (typeof Render_MCP_Tools === "function") Render_MCP_Tools(pending_cached_mcp_tools, pending_disabled_mcp_tools);
			MCPToolCatalogRenderSettingsStatus();
			// Migrate a settings-only legacy catalog into the independent IDB store.
			// A failed mirror write is recorded, but in-memory/settings cache remains usable.
			try { await MCPToolCatalogSaveCatalog(merged); }
			catch (error) { console.warn("[MCP Catalog] Using restored settings cache; separate IDB mirror is unavailable:", error); }
			console.log("[MCP Catalog] Restored cached tool definitions without rediscovery.");
			return merged;
		} catch (error) {
			mcp_tool_catalog_last_error = error && error.message ? error.message : String(error);
			console.error("[MCP Catalog] Cache restoration failed; existing settings cache remains in use:", error);
			MCPToolCatalogRenderSettingsStatus();
			return MCPToolCatalogCurrentProviders();
		} finally {
			mcp_tool_catalog_hydrated = true;
		}
	})();
	return mcp_tool_catalog_hydrate_promise;
}

function MCPToolCatalogHasConfiguredProviders() {
	try {
		return typeof parseMcpUrls === "function" && Object.keys(parseMcpUrls() || {}).length > 0;
	} catch (error) {
		console.warn("[MCP Catalog] Could not enumerate configured providers:", error);
		return false;
	}
}

function MCPToolCatalogCanResolveCatalog() {
	return !!(MCPToolCatalogEnabled() && localsettings && localsettings.enable_tool_use && typeof determine_if_can_use_mcp === "function" && determine_if_can_use_mcp() && MCPToolCatalogHasConfiguredProviders());
}
function MCPToolCatalogIsProviderCurrentlyConfigured(url) {
	if (url === "custom_tools") return !!(localsettings && localsettings.custom_tools_AI_enabled);
	try {
		const configured = (typeof parseMcpUrls === "function") ? (parseMcpUrls() || {}) : {};
		return Object.prototype.hasOwnProperty.call(configured, url);
	} catch (error) {
		console.warn("[MCP Catalog] Could not validate cached provider configuration:", error);
		return false;
	}
}
function MCPToolCatalogTaskWords(text) {
	const stop = new Set(["the", "and", "for", "with", "from", "into", "that", "this", "have", "has", "are", "was", "were", "you", "your", "our", "its", "not", "but", "can", "could", "should", "would", "will", "what", "when", "where", "how", "why", "please", "tool", "tools", "mcp", "use", "using"]);
	const words = String(text || "").toLowerCase().match(/[a-z0-9_:-]{2,}/g) || [];
	const expanded = new Set();
	const synonyms = {
		persist: ["save", "store", "write", "archive"], save: ["persist", "store", "write"], store: ["persist", "save", "write"],
		research: ["search", "investigate", "fetch"], investigate: ["research", "search"], search: ["research", "find", "query"],
		project: ["workspace", "context"], workspace: ["project"], retrieve: ["search", "read", "fetch"],
		read: ["retrieve", "fetch"], update: ["modify", "edit"], create: ["new", "initialize"]
	};
	for (const word of words) {
		if (word.length < 2 || stop.has(word)) continue;
		expanded.add(word);
		for (const synonym of (synonyms[word] || [])) expanded.add(synonym);
	}
	return expanded;
}

function MCPToolCatalogToolRelevance(tool, providerUrl, taskWords, fullText) {
	if (!taskWords || taskWords.size === 0) return 0;
	const original = MCPToolCatalogToolOriginalName(tool).toLowerCase();
	const alias = String(tool && tool.function && tool.function.name || "").toLowerCase();
	const description = String(tool && tool.function && tool.function.description || "").toLowerCase();
	const provider = (MCPToolCatalogProviderIdentity(providerUrl) + " " + MCPToolCatalogProviderId(providerUrl)).toLowerCase();
	const nameText = original + " " + alias;
	let score = 0;
	let schemaMatch = false;
	let providerScore = 0;
	for (const word of taskWords) {
		if (nameText.includes(word)) { score += 7 + Math.min(word.length, 8); schemaMatch = true; }
		if (description.includes(word)) { score += 2 + Math.min(word.length, 6); schemaMatch = true; }
		if (provider.includes(word)) providerScore += 2;
	}
	const phrase = String(fullText || "").toLowerCase().trim();
	if (phrase.length >= 4 && (description.includes(phrase) || nameText.includes(phrase))) { score += 20; schemaMatch = true; }
	// Provider identity alone is insufficient: otherwise naming a provider
	// exposes every tool from a large catalog even when its schema is unrelated.
	return schemaMatch ? score + providerScore : 0;
}

function MCPToolCatalogExtractTextFromMessages(messages) {
	if (!Array.isArray(messages)) return "";
	const selected = messages.slice(-8);
	const parts = [];
	for (const message of selected) {
		if (!message) continue;
		const content = message.content;
		if (typeof content === "string") parts.push(content);
		else if (Array.isArray(content)) {
			for (const item of content) if (item && typeof item.text === "string") parts.push(item.text);
		}
	}
	return parts.join("\n").slice(-MCPToolCatalogSettingNumber("mcp_tool_catalog_task_text_chars", MCP_CATALOG_TASK_TEXT_CHARS_DEFAULT, 1000, 50000));
}

function MCPToolCatalogIsInventoryRequest(text) {
	// Inspect only the tail, where the current user request normally appears.
	// Do not let system instructions or older discussion trigger inventory mode.
	const tail = String(text || "").slice(-1600).toLowerCase();
	return /\b(?:list|show|enumerate|display|print|give me)\b[\s\S]{0,100}\b(?:all|available|cached|registered|configured)\b[\s\S]{0,80}\b(?:mcp\s+)?tools?\b/.test(tail)
		|| /\bwhat\s+(?:mcp\s+)?tools?\s+(?:are\s+)?(?:available|enabled|cached)\b/.test(tail)
		|| /\ball\s+(?:available\s+)?mcp\s+tools?\b/.test(tail);
}

function MCPToolCatalogToolDefinitionsForModel(taskText) {
	// An inventory request is answered from the local catalog. Expose only the
	// compact resolver, not dozens of provider schemas that are irrelevant to
	// listing. This also avoids a large second-generation prompt after lookup.
	if (MCPToolCatalogIsInventoryRequest(taskText)) return [];
	if (!MCPToolCatalogSchemaInjectionEnabled()) return [];
	const candidates = [];
	const disabled = Array.isArray(localsettings.disabled_mcp_tools) ? localsettings.disabled_mcp_tools : [];
	for (const [url, entry] of Object.entries(localsettings.cached_mcp_tools || {})) {
		if (!MCPToolCatalogIsProviderCurrentlyConfigured(url)) continue;
		for (const tool of (entry && Array.isArray(entry.tools) ? entry.tools : [])) {
			if (!tool || !tool.function || !tool.function.name || disabled.includes(tool.function.name)) continue;
			candidates.push({ url, tool, schema: { type: "function", function: MCPToolCatalogClone(tool.function) } });
		}
	}
	// Apply relevance and schema-size limits regardless of whether the
	// current provider cache was restored from IndexedDB or settings storage.
	const maxTools = MCPToolCatalogSettingNumber("mcp_tool_catalog_max_exposed_tools", MCP_CATALOG_MAX_EXPOSED_TOOLS_DEFAULT, 1, 128);
	const maxSchemaChars = MCPToolCatalogSettingNumber("mcp_tool_catalog_max_schema_chars", MCP_CATALOG_MAX_SCHEMA_CHARS_DEFAULT, 4000, 200000);
	const taskTextChars = MCPToolCatalogSettingNumber("mcp_tool_catalog_task_text_chars", MCP_CATALOG_TASK_TEXT_CHARS_DEFAULT, 1000, 50000);
	const totalChars = candidates.reduce((sum, item) => sum + JSON.stringify(item.schema).length, 0);
	if (candidates.length <= maxTools && totalChars <= maxSchemaChars) {
		return candidates.map(item => item.schema);
	}
	// Large catalogs are relevance-filtered using the newest prompt material.
	// The local resolver remains available to retrieve any omitted schema from
	// the cache, without tools/list discovery.
	const text = String(taskText || "").slice(-taskTextChars);
	const words = MCPToolCatalogTaskWords(text);
	if (!words.size) return [];
	const ranked = candidates.map(item => ({
		...item,
		score: MCPToolCatalogToolRelevance(item.tool, item.url, words, text),
		chars: JSON.stringify(item.schema).length
	})).filter(item => item.score > 0).sort((a, b) => b.score - a.score || a.chars - b.chars);
	const output = [];
	let usedChars = 0;
	for (const item of ranked) {
		if (output.length >= maxTools) break;
		if (usedChars + item.chars > maxSchemaChars) continue;
		output.push(item.schema);
		usedChars += item.chars;
	}
	return output;
}

function MCPToolCatalogToolExposureStatus(taskText) {
	const all = [];
	const selected = MCPToolCatalogToolDefinitionsForModel(taskText);
	for (const [url, entry] of Object.entries(localsettings.cached_mcp_tools || {})) {
		if (!MCPToolCatalogIsProviderCurrentlyConfigured(url)) continue;
		for (const tool of (entry && Array.isArray(entry.tools) ? entry.tools : [])) {
			if (tool && tool.function && tool.function.name && !(localsettings.disabled_mcp_tools || []).includes(tool.function.name)) all.push(tool.function.name);
		}
	}
	return { catalog_enabled: MCPToolCatalogEnabled(), schema_injection_enabled: MCPToolCatalogSchemaInjectionEnabled(), cached_enabled_tool_count: all.length, exposed_tool_count: selected.length, max_exposed_tools: MCPToolCatalogSettingNumber("mcp_tool_catalog_max_exposed_tools", MCP_CATALOG_MAX_EXPOSED_TOOLS_DEFAULT, 1, 128), max_schema_chars: MCPToolCatalogSettingNumber("mcp_tool_catalog_max_schema_chars", MCP_CATALOG_MAX_SCHEMA_CHARS_DEFAULT, 4000, 200000), task_text_chars: MCPToolCatalogSettingNumber("mcp_tool_catalog_task_text_chars", MCP_CATALOG_TASK_TEXT_CHARS_DEFAULT, 1000, 50000), selected_tool_names: selected.map(tool => tool.function.name), resolver_available: MCPToolCatalogCanResolveCatalog() };
}

function MCPToolCatalogSearch(query, providerHint, exactName) {
	const words = String(query || "").toLowerCase().split(/[^a-z0-9_:-]+/).filter(word => word.length >= 2);
	const hint = String(providerHint || "").toLowerCase();
	const output = [];
	for (const [url, entry] of Object.entries(localsettings.cached_mcp_tools || {})) {
		if (!MCPToolCatalogIsProviderCurrentlyConfigured(url)) continue;
		const identity = MCPToolCatalogProviderIdentity(url);
		const providerId = MCPToolCatalogProviderId(url);
		if (hint && !url.toLowerCase().includes(hint) && !identity.toLowerCase().includes(hint) && !providerId.toLowerCase().includes(hint)) continue;
		for (const tool of (entry && Array.isArray(entry.tools) ? entry.tools : [])) {
			const alias = tool && tool.function ? String(tool.function.name || "") : "";
			const original = MCPToolCatalogToolOriginalName(tool);
			const description = tool && tool.function ? String(tool.function.description || "") : "";
			if (exactName && alias !== exactName && original !== exactName) continue;
			const haystack = (original + " " + alias + " " + description + " " + identity + " " + providerId).toLowerCase();
			let score = exactName ? 1000 : 0;
			for (const word of words) if (haystack.includes(word)) score += Math.max(1, word.length);
			if (score > 0) output.push({
				provider_url: url, provider_id: providerId, server_identity: identity,
				alias, original_name: original, description, score,
				disabled: Array.isArray(localsettings.disabled_mcp_tools) && localsettings.disabled_mcp_tools.includes(alias),
				discovery_status: String(entry.discovery_status || "complete")
			});
		}
	}
	return output.sort((a, b) => b.score - a.score).slice(0, 12);
}

function MCPToolCatalogBuildInventory(providerHint) {
	const hint = String(providerHint || "").toLowerCase();
	const disabledAliases = new Set(Array.isArray(localsettings.disabled_mcp_tools) ? localsettings.disabled_mcp_tools : []);
	const providers = [];
	const enabledTools = [];
	const disabledTools = [];
	const notFullyDiscovered = [];
	for (const [url, entry] of Object.entries(localsettings.cached_mcp_tools || {})) {
		if (!MCPToolCatalogIsProviderCurrentlyConfigured(url)) continue;
		const providerId = MCPToolCatalogProviderId(url);
		const identity = MCPToolCatalogProviderIdentity(url);
		if (hint && !url.toLowerCase().includes(hint) && !providerId.toLowerCase().includes(hint) && !identity.toLowerCase().includes(hint)) continue;
		const discoveryStatus = String(entry.discovery_status || "legacy_cached");
		const tools = Array.isArray(entry.tools) ? entry.tools : [];
		providers.push({ provider_id: providerId, server_identity: identity, discovery_status: discoveryStatus, cached_tool_count: tools.length });
		if (discoveryStatus !== "complete" && discoveryStatus !== "legacy_cached") {
			notFullyDiscovered.push({ provider_id: providerId, server_identity: identity, discovery_status: discoveryStatus, last_error: String(entry.last_error || "") });
		} else if (discoveryStatus === "unscanned" || discoveryStatus === "failed") {
			notFullyDiscovered.push({ provider_id: providerId, server_identity: identity, discovery_status: discoveryStatus, last_error: String(entry.last_error || "") });
		}
		for (const tool of tools) {
			if (!tool || !tool.function || !tool.function.name) continue;
			const alias = String(tool.function.name);
			const originalName = MCPToolCatalogToolOriginalName(tool);
			const description = String(tool.function.description || tool.function.title || "").replace(/\s+/g, " ").trim();
			const item = { provider_id: providerId, server_identity: identity, alias, original_name: originalName, description: description.slice(0, 180), disabled: disabledAliases.has(alias) };
			if (item.disabled) disabledTools.push(item); else enabledTools.push(item);
		}
	}
	enabledTools.sort((a, b) => a.provider_id.localeCompare(b.provider_id) || a.alias.localeCompare(b.alias));
	disabledTools.sort((a, b) => a.provider_id.localeCompare(b.provider_id) || a.alias.localeCompare(b.alias));
	providers.sort((a, b) => a.provider_id.localeCompare(b.provider_id));
	return {
		provider_count: providers.length,
		tool_count: enabledTools.length,
		disabled_tool_count: disabledTools.length,
		providers,
		tools: enabledTools,
		disabled_tools: disabledTools,
		providers_not_fully_discovered: notFullyDiscovered,
		internal_tools: MCPToolCatalogCanResolveCatalog() ? [MCP_CATALOG_RESOLVER_NAME] : []
	};
}

function MCPToolCatalogFormatInventory(inventory, refresh) {
	const results = Array.isArray(refresh && refresh.provider_results) ? refresh.provider_results : [];
	const refreshAttempted = !!(refresh && refresh.refresh_attempted);
	const toolsListAttempts = results.filter(item => item && item.mcp_tools_list_attempted === true).length;
	const successfulCount = results.filter(item => item && item.status === "complete").length;
	const successfulDiscoveryCount = results.filter(item => item && item.status === "complete" && item.mcp_tools_list_attempted === true).length;
	const failedCount = results.length - successfulCount;
	const lines = [
		refreshAttempted ? "## MCP tool inventory — refresh results" : "## Cached MCP tool inventory",
		"Providers: " + inventory.provider_count + " | Enabled provider tools: " + inventory.tool_count + " | Disabled tools: " + inventory.disabled_tool_count
	];
	if (!refreshAttempted) {
		lines.push("Cache-only listing; no provider refresh was requested.");
	} else {
		lines.push("Provider refreshes: " + successfulCount + " succeeded, " + failedCount + " failed, " + results.length + " attempted.");
		lines.push("MCP tools/list request attempts: " + toolsListAttempts + ".");
		lines.push("Successful MCP tools/list discoveries: " + successfulDiscoveryCount + ".");
		if (refresh.cache_persisted === true) lines.push("Persistent catalog: saved and read-back verified.");
		else if (refresh.cache_persisted === false) lines.push("WARNING: refreshed definitions are available in this session, but IndexedDB persistence failed.");
		for (const result of results) {
			const name = String(result.provider_id || result.server_identity || "Unknown provider");
			if (result.status === "complete") {
				const source = result.mcp_tools_list_attempted ? "tools/list succeeded" : "local custom-tool catalog refreshed";
				lines.push("- " + name + ": refreshed; " + Number(result.tool_count || 0) + " tools; " + source + ".");
			} else {
				const stage = result.mcp_tools_list_attempted ? "tools/list request failed" : "provider initialization failed before tools/list";
				const detail = String(result.error || "No error detail supplied.").replace(/\s+/g, " ").replace(/https?:\/\/[^\s"'<>]+/gi, value => MCPToolCatalogProviderIdentity(value)).replace(/(authorization|bearer|token|api[_-]?key|password|secret)(\s*[:=]\s*)[^\s,;]+/gi, "$1$2[redacted]").slice(0, 300);
				lines.push("- " + name + ": FAILED (" + stage + ")" + (detail ? " — " + detail : ""));
			}
		}
		if (results.length === 0) lines.push("No configured provider was selected; no discovery request was sent.");
	}
	for (const provider of inventory.providers) {
		const tools = inventory.tools.filter(item => item.provider_id === provider.provider_id);
		const disabled = inventory.disabled_tools.filter(item => item.provider_id === provider.provider_id);
		lines.push("", "### " + provider.provider_id + " (" + provider.server_identity + ") — " + provider.discovery_status);
		for (const tool of tools) {
			const original = tool.original_name !== tool.alias ? " [provider name: " + tool.original_name + "]" : "";
			lines.push("- `" + tool.alias + "`" + original + (tool.description ? " — " + tool.description : ""));
		}
		for (const tool of disabled) lines.push("- `" + tool.alias + "` — disabled in Lite settings");
		if (!tools.length && !disabled.length) lines.push("- No cached tool definitions");
	}
	if (inventory.internal_tools.length) lines.push("", "### Lite internal tools", ...inventory.internal_tools.map(name => "- `" + name + "` (local catalog utility; not an MCP provider tool)"));
	if (inventory.providers_not_fully_discovered.length) {
		lines.push("", "### Discovery caveat", "Some configured providers do not have a complete discovery record:");
		for (const provider of inventory.providers_not_fully_discovered) lines.push("- " + provider.provider_id + " — " + provider.discovery_status + (provider.last_error ? ": " + provider.last_error : ""));
		lines.push("The inventory above reflects cached schemas; providers with incomplete discovery may expose additional tools.");
	}
	if (!inventory.providers.length) lines.push("", "No configured MCP providers with cached catalogs were found.");
	return lines.join("\n");
}
function MCPToolCatalogConfiguredProviderEntries(providerHint) {
	const configured = (typeof parseMcpUrls === "function") ? parseMcpUrls() : {};
	const hint = String(providerHint || "").toLowerCase();
	let entries = Object.entries(configured || {});
	if (hint) {
		entries = entries.filter(([url]) => {
			const identity = MCPToolCatalogProviderIdentity(url);
			return String(url).toLowerCase().includes(hint) || identity.toLowerCase().includes(hint) || MCPToolCatalogProviderId(url).toLowerCase().includes(hint);
		});
	}
	return entries;
}

function MCPToolCatalogRefreshOneProvider(url, config) {
	if (url === "custom_tools") {
		const customtools = customtools_sanitize_list(localsettings.custom_tools);
		const tools = customtools.map(item => ({
			type: "function",
			function: filter_obj_by_keys(item, ["name", "description", "parameters"]),
			_mcp: { original_name: item.name, provider_id: MCPToolCatalogProviderId(url), server_identity: "custom_tools" }
		}));
		return Promise.resolve({ ok: true, tools, error: "", mcp_tools_list_attempted: false });
	}
	const apikey = config && config.apikey ? config.apikey : null;
	const customHeaders = apikey ? { "Authorization": "Bearer " + apikey } : {};
	let requestUrl = url;
	if (localsettings.corsproxy_mcp) requestUrl = apply_proxy_url(url, true);
	return MCPInit(requestUrl, customHeaders).then(client => {
		if (!client) return { ok: false, tools: [], error: "MCP initialization failed", mcp_tools_list_attempted: false };
		return MCPToolList(client).then(result => {
			if (!result || result.ok !== true || !Array.isArray(result.tools)) {
				return { ok: false, tools: [], error: (result && result.error) || "MCP tools/list did not return a valid tools array", mcp_tools_list_attempted: true };
			}
			return { ok: true, tools: result.tools, error: "", mcp_tools_list_attempted: true };
		}).catch(error => ({ ok: false, tools: [], error: error && error.message ? error.message : String(error), mcp_tools_list_attempted: true }));
	}).catch(error => ({ ok: false, tools: [], error: error && error.message ? error.message : String(error), mcp_tools_list_attempted: false }));
}
async function MCPToolCatalogListProviderTools(mcp_client) {
	if (!mcp_client || typeof mcp_client.request !== "function") throw new Error("MCP initialization returned no usable request client");
	const collected = new Map();
	let cursor = null;
	let pageCount = 0;
	const maxPages = MCPToolCatalogSettingNumber("mcp_tool_catalog_max_discovery_pages", 100, 1, 500);
	while (true) {
		if (++pageCount > maxPages) throw new Error("MCP tools/list pagination exceeded the configured per-provider page limit (" + maxPages + ")");
		const response = await mcp_client.request("tools/list", cursor ? { cursor } : {});
		if (!response || !response.result || !Array.isArray(response.result.tools)) {
			const detail = response && response.error && response.error.message ? response.error.message : "MCP tools/list response did not contain result.tools[]";
			throw new Error(detail);
		}
		for (const tool of response.result.tools) {
			const name = String(tool && tool.name || "");
			if (!name) continue;
			collected.set(name, {
				type: "function",
				function: {
					name,
					description: String(tool.description || tool.title || ""),
					parameters: tool.inputSchema || { type: "object", properties: {} }
				},
				_mcp: {
					original_name: name,
					title: String(tool.title || ""),
					input_schema: tool.inputSchema || { type: "object", properties: {} },
					output_schema: tool.outputSchema || null,
					annotations: tool.annotations || {},
					meta: tool._meta || {}
				}
			});
		}
		cursor = response.result.nextCursor || null;
		if (!cursor) break;
	}
	return { ok: true, tools: [...collected.values()], error: "", pages: pageCount };
}

function MCPToolCatalogIsUnknownToolError(message) {
	const text = String(message || "");
	return /\b(?:unknown\s+tool|no\s+such\s+tool|method\s+not\s+found|tool(?:\s+name)?[^\n.]{0,100}\bnot\s+found|tool[^\n.]{0,100}\bdoes\s+not\s+exist)\b/i.test(text);
}

async function MCPToolCatalogResolveNeededTool(args) {
	args = args && typeof args === "object" ? args : {};
	const query = String(args.query || args.capability || args.tool_name || "").trim();
	const exactName = String(args.tool_name || "").trim();
	const providerHint = String(args.provider_hint || args.provider || "").trim();
	const forceRefresh = args.force_refresh === true;
	const inventoryRequest = args.action === "list" || args.list_all === true || MCPToolCatalogIsInventoryRequest(query);
	if (!query && !exactName && !inventoryRequest) return { ok: false, status: "invalid_request", error: "Supply a tool_name, capability, or descriptive query." };
	// A plain inventory request is served directly from the local cache. It does
	// not perform discovery and does not return provider schemas for reinjection.
	if (inventoryRequest && !forceRefresh) {
		const inventory = MCPToolCatalogBuildInventory(providerHint);
		return { ok: true, status: "catalog_inventory", refreshed: false, discovery_performed: false,
			direct_display: true, inventory, display_text: MCPToolCatalogFormatInventory(inventory) };
	}

	// Normal resolution is cache-first. A warranted forced refresh bypasses
	// cache shortcuts and rediscovers the selected provider scope.
	let matches = MCPToolCatalogSearch(query, providerHint, exactName);
	if (!forceRefresh && matches.length) {
		const enabledMatches = matches.filter(match => !match.disabled);
		if (enabledMatches.length) {
			return { ok: true, status: "cached_match", refreshed: false, matches: enabledMatches,
				instruction: MCPToolCatalogSchemaInjectionInstruction() };
		}
		return { ok: false, status: "tool_disabled_by_user", refreshed: false, matches,
			error: "Matching cached tools are present but disabled by the user's settings. Do not rediscover or invoke them; ask the user to enable the appropriate tool if required." };
	}

	if (!forceRefresh && !MCPToolCatalogAutoDiscoverEnabled()) {
		return { ok: false, status: "cache_miss_discovery_disabled", refreshed: false, matches: [],
			error: "No matching tool exists in the local cache, and automatic discovery of missing tools is disabled in settings. Ask the user to enable it or explicitly refresh the relevant provider." };
	}

	const signature = MCPToolCatalogSignature(localsettings.cached_mcp_tools || {});
	const lookupKey = MCPToolCatalogHash((providerHint + "|" + (exactName || query).toLowerCase()).trim());
	let catalog;
	try {
		catalog = await MCPToolCatalogLoadCatalog();
	} catch (error) {
		// Existing settings cache and provider configuration remain usable even if
		// the separate catalog record is corrupt or temporarily unreadable.
		console.warn("[MCP Catalog] Resolver is using the settings cache after an IDB read error:", error);
		catalog = mcp_tool_catalog_data || { schema_version: MCP_CATALOG_SCHEMA_FORMAT, catalog_revision: 0, providers: {}, missing_lookups: {} };
		mcp_tool_catalog_data = catalog;
	}
	const prior = catalog.missing_lookups && catalog.missing_lookups[lookupKey];
	if (!forceRefresh && prior && prior.catalog_signature === signature) {
		return { ok: false, status: "not_found_cached", refreshed: false, matches: [],
			error: "No matching tool exists in the cached catalog. A targeted refresh for this request was already attempted; use the explicit Connect / Refresh All control if the provider configuration has changed." };
	}

	if (!forceRefresh && !providerHint) {
		const configured = (typeof parseMcpUrls === "function") ? (parseMcpUrls() || {}) : {};
		const availableProviders = Object.keys(configured).map(url => ({
			provider_id: MCPToolCatalogProviderId(url),
			server_identity: MCPToolCatalogProviderIdentity(url)
		}));
		return { ok: false, status: "provider_hint_required", refreshed: false, matches: [],
			available_providers: availableProviders,
			error: "No matching tool was found in the local catalog. To avoid scanning every MCP server, select one provider using its provider_id or server_identity as provider_hint, then resolve again. Use force_refresh=true without provider_hint when a full scan is warranted; the model may initiate it when cached definitions appear stale or incomplete." };
	}
	const providers = MCPToolCatalogConfiguredProviderEntries(providerHint);
	if (!providers.length) return { ok: false, status: providerHint ? "provider_hint_not_found" : "no_providers", refreshed: false, matches: [], error: providerHint ? "No configured MCP provider matches the supplied provider_hint. No discovery was performed." : "No configured MCP providers are available for discovery." };
	const previous = MCPToolCatalogClone(localsettings.cached_mcp_tools || {});
	const next = MCPToolCatalogClone(previous);
	const providerResults = [];
	for (const [url, config] of providers) {
		const result = await MCPToolCatalogRefreshOneProvider(url, config);
		const oldEntry = next[url] || previous[url] || { apikey: config.apikey || null, tools: [] };
		if (result.ok) {
			next[url] = {
				apikey: config.apikey || null,
				tools: result.tools,
				discovery_status: "complete",
				last_discovered_at: Date.now(),
				last_error: ""
			};
		} else {
			// A failed recheck never destroys a previously working cached schema.
			next[url] = {
				...oldEntry,
				apikey: config.apikey || oldEntry.apikey || null,
				discovery_status: "failed",
				last_error: result.error
			};
		}
		providerResults.push({ provider_id: MCPToolCatalogProviderId(url), server_identity: MCPToolCatalogProviderIdentity(url), status: result.ok ? "complete" : "failed", tool_count: result.ok ? result.tools.length : (oldEntry.tools || []).length, error: result.error || "", mcp_tools_list_attempted: result.mcp_tools_list_attempted === true });
	}
	const disabled = Array.isArray(localsettings.disabled_mcp_tools) ? localsettings.disabled_mcp_tools.slice() : [];
	const newDisabled = MCPToolCatalogRebuildToolAliases(next, previous, disabled);
	pending_cached_mcp_tools = next;
	localsettings.cached_mcp_tools = MCPToolCatalogClone(next);
	pending_disabled_mcp_tools = newDisabled;
	localsettings.disabled_mcp_tools = newDisabled.slice();
	catalog.missing_lookups = catalog.missing_lookups || {};
	if (forceRefresh) catalog.missing_lookups = {};
	else if (providerResults.every(item => item.status === "complete")) {
		catalog.missing_lookups[lookupKey] = { catalog_signature: MCPToolCatalogSignature(next), attempted_at: Date.now() };
	} else {
		// A failed provider discovery is not proof that the required tool is
		// absent. Do not cache a negative result while any scoped provider failed.
		delete catalog.missing_lookups[lookupKey];
	}
	mcp_tool_catalog_data = catalog;
	let cachePersisted = true;
	try { await MCPToolCatalogSaveCatalog(next); }
	catch (error) { cachePersisted = false; mcp_tool_catalog_last_error = error && error.message ? error.message : String(error); }
	if (typeof Render_MCP_Tools === "function") Render_MCP_Tools(pending_cached_mcp_tools, pending_disabled_mcp_tools);
	matches = MCPToolCatalogSearch(query, providerHint, exactName);
	const enabledMatches = matches.filter(match => !match.disabled);
	if (inventoryRequest) {
		const inventory = MCPToolCatalogBuildInventory(providerHint);
		const discoveryAttempted = providerResults.some(item => item.mcp_tools_list_attempted === true);
		const discoveryPerformed = providerResults.some(item => item.status === "complete" && item.mcp_tools_list_attempted === true);
		const anyProviderSucceeded = providerResults.some(item => item.status === "complete");
		return { ok: anyProviderSucceeded, status: anyProviderSucceeded ? "catalog_inventory_refreshed" : "catalog_inventory_refresh_failed",
			refreshed: true, refresh_attempted: true, discovery_attempted: discoveryAttempted, discovery_performed: discoveryPerformed, cache_persisted: cachePersisted,
			provider_results: providerResults, direct_display: true, inventory,
			display_text: MCPToolCatalogFormatInventory(inventory, { refresh_attempted: true, discovery_attempted: discoveryAttempted, discovery_performed: discoveryPerformed, cache_persisted: cachePersisted, provider_results: providerResults }) };
	}
	return {
		ok: forceRefresh ? providerResults.some(item => item.status === "complete") : enabledMatches.length > 0,
		status: forceRefresh ? "catalog_refreshed" : (enabledMatches.length > 0 ? "refreshed_match" : (matches.length > 0 ? "tool_disabled_by_user" : (providerResults.some(item => item.status === "failed") ? "discovery_failed" : "not_found_after_refresh"))),
		refreshed: true,
		cache_persisted: cachePersisted,
		provider_results: providerResults,
		matches: enabledMatches.length > 0 ? enabledMatches : matches,
		tools: forceRefresh ? MCPToolCatalogToolDefinitionsForModel().map(tool => ({ name: tool.function.name, description: tool.function.description })) : undefined,
		error: !forceRefresh && enabledMatches.length === 0 && providerResults.some(item => item.status === "failed")
			? "At least one configured provider could not be discovered. The required capability has not been proven absent; a later needed-tool lookup may retry the failed provider(s)."
			: "",
		instruction: MCPToolCatalogResolveInstruction(forceRefresh, cachePersisted, enabledMatches.length > 0, matches.length > 0, exactName)
	};
}

function MCPToolCatalogResolverToolDefinition() {
	return {
		type: "function",
		function: {
			name: MCP_CATALOG_RESOLVER_NAME,
			description: "Local KoboldAI Lite MCP catalog resolver. Use action=list for an inventory. Without force_refresh it displays the cache only; with force_refresh=true it refreshes configured provider catalogs through MCP tools/list before displaying the result. Use force_refresh when a fresh scan is warranted, whether requested by the user or initiated by the model because cached definitions may be stale or incomplete. Avoid unnecessary repeated full scans. Missing-capability resolution remains cache-first. The resolver does not execute provider tools and does not claim external operations succeeded.",
			parameters: {
				type: "object",
				properties: {
					action: { type: "string", enum: ["resolve", "list"], description: "Use list when the user asks to list/show/enumerate all cached available MCP tools. Use resolve for a specific missing capability." },
				query: { type: "string", description: "What capability or operation is needed, e.g. persist research findings in the project context store; for inventory listing, use action=list." },
					tool_name: { type: "string", description: "Optional exact MCP tool name if known." },
					provider_hint: { type: "string", description: "Optional provider scope for a targeted refresh; use a provider_id or server_identity returned by the resolver. Omit with force_refresh=true to refresh all configured providers." },
					capability: { type: "string", description: "Optional capability label, such as knowledge.persist." },
					force_refresh: { type: "boolean", description: "Set true when a fresh scan is warranted, either at the user’s request or when the model determines cached definitions may be stale or incomplete. Refreshes provider_hint scope, or all configured providers when provider_hint is omitted." }
				},
				required: ["query"]
			}
		}
	};
}

function MCPToolCatalogStatus() {
	const providers = localsettings.cached_mcp_tools || {};
	const output = Object.entries(providers).map(([url, entry]) => ({
		provider_id: MCPToolCatalogProviderId(url),
		server_identity: MCPToolCatalogProviderIdentity(url),
		discovery_status: entry.discovery_status || "legacy_cached",
		last_discovered_at: Number(entry.last_discovered_at || 0),
		tool_count: Array.isArray(entry.tools) ? entry.tools.length : 0,
		last_error: entry.last_error || ""
	}));
	return {
		enabled: MCPToolCatalogEnabled(),
		schema_injection_enabled: MCPToolCatalogSchemaInjectionEnabled(),
		auto_discover_missing: !!(localsettings && localsettings.mcp_tool_catalog_discover_missing !== false),
		cache_key: MCP_CATALOG_STORAGE_KEY,
		schema_version: MCP_CATALOG_SCHEMA_FORMAT,
		periodic_rediscovery: false,
		max_exposed_tools: MCPToolCatalogSettingNumber("mcp_tool_catalog_max_exposed_tools", MCP_CATALOG_MAX_EXPOSED_TOOLS_DEFAULT, 1, 128),
		max_schema_chars: MCPToolCatalogSettingNumber("mcp_tool_catalog_max_schema_chars", MCP_CATALOG_MAX_SCHEMA_CHARS_DEFAULT, 4000, 200000),
		task_text_chars: MCPToolCatalogSettingNumber("mcp_tool_catalog_task_text_chars", MCP_CATALOG_TASK_TEXT_CHARS_DEFAULT, 1000, 50000),
		max_discovery_pages: MCPToolCatalogSettingNumber("mcp_tool_catalog_max_discovery_pages", 100, 1, 500),
		provider_count: output.length,
		tool_count: output.reduce((sum, item) => sum + item.tool_count, 0),
		providers: output,
		cache_error: mcp_tool_catalog_last_error
	};
}
