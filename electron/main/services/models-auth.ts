import { stat } from "fs/promises";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join, resolve } from "path";
import { randomUUID } from "crypto";
import { app } from "electron";
import type { AssistantMessage } from "@earendil-works/pi-ai/compat";
import { getAgentDir, ModelRuntime, type SettingsManager } from "@earendil-works/pi-coding-agent";
import { createLoginOptions, createModelRuntimeWithExtensions, createSettingsManagerForCwd, getModelRuntimeForCwd, getModelRuntimeWithExtensions } from "@/lib/model-runtime";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import {
  loadModelsWithCache,
  withModelRuntimeError,
  withSafeModelLoadFailure,
  type ModelsData,
} from "@/lib/models-cache";
import { orderSelectorModels, resolveVisibleModels, selectInitialModelScope } from "@/lib/model-scope";
import { providerDisplayNames, withDeferredProviderModels } from "@/lib/deferred-provider-models";
import { getAllowedFileRoots, isExistingFilePathAllowed } from "@/lib/file-access";
import { cwdMissingBody } from "@/lib/missing-cwd";
import { inferRemovedWorktree } from "@/lib/worktree";
import {
  projectSettingsPath,
  shadowingProjectKeys,
  writeDefaultPreferences,
  type DefaultPreferencesEdit,
} from "@/lib/default-preferences";
import { isThinkingLevel } from "@/lib/thinking-levels";
import { errorMessage } from "@/lib/errors";
import { ModelsConfigReadError, readModelsConfig, writeModelsConfig } from "@/lib/models-config-store";
import { ContextWindowError, normalizeContextWindowOverrides } from "@/lib/model-context";
import { checkProviderEntries, ProviderEntryError } from "@/lib/model-provider-check";
import { checkImageMaxBytes, ImageMaxBytesError } from "@/lib/model-image-limits";
import { checkSamplingParams, SamplingParamsError } from "@/lib/model-sampling-params";
import { buildApiKeyProviderList, buildOAuthProviderList, LLAMA_CPP_PROVIDER_ID } from "@/lib/provider-listing";
import { refreshModelCatalogs } from "@/lib/model-catalog-refresh";
import { hasAvailableModel, saveProviderDefaultAfterAuth } from "@/lib/provider-default-model";
import { collectProviderListingInputs } from "@/lib/provider-listing-runtime";
import { invalidateModelsCache } from "@/lib/models-cache";
import { removeStoredCredentialIfType, storeProviderCredential } from "@/lib/provider-credential-store";
import { resolveModelDiscoveryAuth } from "@/lib/model-discovery-auth";
import { buildModelsListUrl, parseDiscoveredModels } from "@/lib/model-discovery";
import {
  flattenModelsDevCatalog,
  recommendModelCatalogPreset,
  searchModelCatalog,
  type ModelCatalogEntry,
} from "@/lib/model-catalog";
import { getPiWebReleaseUrl, isNewerStableVersion } from "@/lib/app-update";
import { isPiOffline } from "@/lib/pi-offline";
import type { AuthEvent, AuthPrompt } from "@earendil-works/pi-ai";

/**
 * Ports of app/api/{models, models-config, models-config/test,
 * models-config/discover, models-config/catalog, auth/*, app-update}.
 */

type StatusBody = { status: number; body: Record<string, unknown> };

async function loadModels(cwd: string, scopeAll = false): Promise<ModelsData> {
  const nameMap = new Map<string, string>();
  let modelList: { id: string; name: string; provider: string; providerName: string }[] = [];
  let defaultModel: { provider: string; modelId: string } | null = null;
  const thinkingLevels: Record<string, string[]> = {};
  const thinkingLevelMaps: Record<string, Record<string, string | null>> = {};

  const agentDir = getAgentDir();
  const settings: SettingsManager = createSettingsManagerForCwd(cwd, agentDir);
  const modelRuntime = await getModelRuntimeForCwd(cwd, settings, agentDir);
  const modelError = modelRuntime.getError();
  const providerNames = providerDisplayNames(modelRuntime);
  // `enabledModels` supports globs and fuzzy patterns, so resolve it the same
  // way the CLI does instead of comparing pattern strings literally (#307).
  const scope = await resolveVisibleModels(
    withDeferredProviderModels(modelRuntime),
    scopeAll ? undefined : settings.getEnabledModels(),
  );
  const { visible, thinkingLevelPins, warnings } = scope;
  modelList = orderSelectorModels(scope).map((m) => ({
    id: m.id,
    name: m.name,
    provider: m.provider,
    // The selector groups by provider id, but labels the group with its display
    // name; models.json providers get theirs from `name` too.
    providerName: providerNames.get(m.provider) ?? m.provider,
    input: m.input,
  }));
  for (const m of visible) {
    const key = `${m.provider}:${m.id}`;
    nameMap.set(key, m.name);
    thinkingLevels[key] = getSupportedThinkingLevels(m);
    if (m.thinkingLevelMap) thinkingLevelMaps[key] = m.thinkingLevelMap;
  }

  const defaultProvider = settings.getDefaultProvider();
  const defaultModelId = settings.getDefaultModel();
  const initial = selectInitialModelScope(scope, {
    ...(defaultProvider && defaultModelId
      ? { defaultModel: { provider: defaultProvider, modelId: defaultModelId } }
      : {}),
  });
  if (initial.model) {
    defaultModel = { provider: initial.model.provider, modelId: initial.model.id };
  }
  // Upstream 3f07a5f: the resolved default the new-session selector shows —
  // the scope pin, else the per-model setting, else the global default.
  const defaultThinkingLevel = initial.thinkingLevel
    ?? (initial.model
      ? settings.getModelThinkingLevel(initial.model.provider, initial.model.id)
      : undefined)
    ?? settings.getDefaultThinkingLevel()
    ?? null;
  // The global default the Save button wrote, before per-session overrides —
  // the selector marks it as the saved default (upstream 6a1246e).
  const savedDefaultThinkingLevel = settings.getDefaultThinkingLevel() ?? null;

  return withModelRuntimeError(
    {
      models: Object.fromEntries(nameMap),
      modelList,
      defaultModel,
      defaultThinkingLevel,
      savedDefaultThinkingLevel,
      thinkingLevels,
      thinkingLevelMaps,
      thinkingLevelPins,
      ...(warnings.length > 0 ? { modelScopeWarnings: warnings } : {}),
      isScoped: scopeAll ? false : scope.scopedModels.length > 0,
    },
    modelError,
  );
}

const EMPTY_MODELS: ModelsData = {
  models: {},
  modelList: [],
  defaultModel: null,
  defaultThinkingLevel: null,
  savedDefaultThinkingLevel: null,
  thinkingLevels: {},
  thinkingLevelMaps: {},
  thinkingLevelPins: {},
  isScoped: false,
};

/** GET /api/models?cwd= */
export async function modelsGet(rawCwd: string | null, scope: "all" | null = null): Promise<StatusBody> {
  const requestedCwd = resolve(rawCwd || process.cwd());
  const scopeAll = scope === "all";
  // A subagent run isolated in a worktree has that worktree removed when the run
  // finishes, yet its session file still records the worktree as its cwd. Fall back
  // to the main repo it branched from, so opening a finished subagent resolves the
  // same models a non-isolated one would. The roots check below runs on the folder
  // actually answered from, so the fallback reaches no project that was not allowed
  // by name already. The list still says the asked folder is gone (`missingCwd`):
  // a prompt there is refused all the same, so the composer warns before it (#1891).
  const cwd = existsSync(requestedCwd)
    ? requestedCwd
    : inferRemovedWorktree(requestedCwd)?.projectRoot ?? requestedCwd;
  const missingCwd = cwd === requestedCwd ? undefined : requestedCwd;

  let cwdStat;
  try {
    cwdStat = await stat(cwd);
  } catch {
    return { status: 400, body: cwdMissingBody(cwd) };
  }
  if (!cwdStat.isDirectory()) {
    return { status: 400, body: { error: `Not a directory: ${cwd}` } };
  }
  const allowedRoots = await getAllowedFileRoots();
  if (!isExistingFilePathAllowed(cwd, allowedRoots)) {
    return { status: 403, body: { error: "Access denied" } };
  }

  try {
    const cacheKey = scopeAll ? `${cwd}#all` : cwd;
    const data = await loadModelsWithCache(cacheKey, () => loadModels(cwd, scopeAll));
    return { status: 200, body: (missingCwd ? { ...data, missingCwd } : data) as unknown as Record<string, unknown> };
  } catch {
    const data = withSafeModelLoadFailure(EMPTY_MODELS);
    return { status: 200, body: (missingCwd ? { ...data, missingCwd } : data) as unknown as Record<string, unknown> };
  }
}

/** PUT /api/models/default — save global default model and/or thinking level. */
export async function modelsDefaultPut(rawBody: unknown): Promise<StatusBody> {
  if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
    return { status: 400, body: { error: "Invalid JSON body" } };
  }
  const body = rawBody as { cwd?: unknown; provider?: unknown; modelId?: unknown; thinkingLevel?: unknown };
  const edit: DefaultPreferencesEdit = {};
  if (body.provider !== undefined || body.modelId !== undefined) {
    if (typeof body.provider !== "string" || !body.provider || typeof body.modelId !== "string" || !body.modelId) {
      return { status: 400, body: { error: "Expected provider and modelId, or a valid thinkingLevel" } };
    }
    edit.model = { provider: body.provider, modelId: body.modelId };
  }
  if (body.thinkingLevel !== undefined) {
    if (!isThinkingLevel(body.thinkingLevel)) {
      return { status: 400, body: { error: "Expected provider and modelId, or a valid thinkingLevel" } };
    }
    edit.thinkingLevel = body.thinkingLevel;
  }
  if (!edit.model && !edit.thinkingLevel) {
    return { status: 400, body: { error: "Expected provider and modelId, or a valid thinkingLevel" } };
  }

  const cwd = resolve(typeof body.cwd === "string" && body.cwd ? body.cwd : process.cwd());
  let cwdStat;
  try {
    cwdStat = await stat(cwd);
  } catch {
    return { status: 400, body: { error: `Directory does not exist: ${cwd}` } };
  }
  if (!cwdStat.isDirectory()) {
    return { status: 400, body: { error: `Not a directory: ${cwd}` } };
  }
  const allowedRoots = await getAllowedFileRoots();
  if (!isExistingFilePathAllowed(cwd, allowedRoots)) {
    return { status: 403, body: { error: "Access denied" } };
  }

  try {
    const agentDir = getAgentDir();
    const settingsManager = createSettingsManagerForCwd(cwd, agentDir);

    const shadowed = shadowingProjectKeys(settingsManager, edit);
    if (shadowed.length > 0) {
      const settingsPath = projectSettingsPath(cwd);
      return {
        status: 409,
        body: {
          error: `${settingsPath} sets ${shadowed.join(", ")} for this project, so a global default would not apply here.`,
          reason: "project-scope",
          settingsPath,
          keys: shadowed,
        },
      };
    }

    if (edit.model) {
      const modelRuntime = await getModelRuntimeForCwd(cwd, settingsManager, agentDir);
      const scope = await resolveVisibleModels(withDeferredProviderModels(modelRuntime), settingsManager.getEnabledModels());
      const { provider, modelId } = edit.model;
      if (!scope.visible.some((model) => model.provider === provider && model.id === modelId)) {
        return { status: 404, body: { error: `Model not available: ${provider}/${modelId}` } };
      }
    }

    await writeDefaultPreferences(settingsManager, edit);
    invalidateModelsCache();
    return {
      status: 200,
      body: {
        ok: true,
        ...(edit.model ? { defaultModel: edit.model } : {}),
        ...(edit.thinkingLevel ? { defaultThinkingLevel: edit.thinkingLevel } : {}),
      },
    };
  } catch (error) {
    return { status: 500, body: { error: errorMessage(error) } };
  }
}

/** GET /api/models-config */
export function modelsConfigGet(): Record<string, unknown> {
  return readModelsConfig() as unknown as Record<string, unknown>;
}

/** PUT /api/models-config — rejects bodies without a providers record. */
export function modelsConfigPut(body: Record<string, unknown> | undefined | null): StatusBody {
  // Upstream parity note: the HTTP route would 500 on a missing body; the IPC
  // boundary must not default undefined → {} (that shape is schema-invalid
  // and once wiped a user's models.json via a stray probe call).
  if (
    typeof body !== "object"
    || body === null
    || Array.isArray(body)
    || typeof (body as Record<string, unknown>).providers !== "object"
    || (body as Record<string, unknown>).providers === null
    || Array.isArray((body as Record<string, unknown>).providers)
  ) {
    return { status: 400, body: { error: "models.json requires a providers object" } };
  }
  try {
    const config = normalizeContextWindowOverrides(body);
    checkProviderEntries(config);
    checkImageMaxBytes(config);
    checkSamplingParams(config);
    writeModelsConfig(config);
    return { status: 200, body: { success: true } };
  } catch (error) {
    if (
      error instanceof ContextWindowError
      || error instanceof ProviderEntryError
      || error instanceof ImageMaxBytesError
      || error instanceof SamplingParamsError
    ) {
      return { status: 400, body: { error: error.message } };
    }
    if (error instanceof ModelsConfigReadError) {
      return { status: 422, body: { error: error.message } };
    }
    return { status: 500, body: { error: String(error) } };
  }
}

// ---------------------------------------------------------------------------
// models-config/test
// ---------------------------------------------------------------------------

const TEST_TIMEOUT_MS = 20_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function getAssistantText(message: AssistantMessage): string {
  return message.content
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("");
}

/** POST /api/models-config/test */
export async function modelsTest(body: Record<string, unknown>): Promise<StatusBody> {
  let tempDir: string | undefined;
  try {
    const providerName = typeof body.providerName === "string" ? body.providerName.trim() : "";
    if (!providerName) return { status: 400, body: { ok: false, error: "providerName is required" } };
    if (!isRecord(body.provider)) return { status: 400, body: { ok: false, error: "provider is required" } };
    if (!isRecord(body.model)) return { status: 400, body: { ok: false, error: "model is required" } };

    const modelId = typeof body.model.id === "string" ? (body.model.id as string).trim() : "";
    if (!modelId) return { status: 400, body: { ok: false, error: "Model ID is required" } };

    tempDir = mkdtempSync(join(tmpdir(), "pi-web-model-test-"));
    const modelsPath = join(tempDir, "models.json");
    writeFileSync(modelsPath, JSON.stringify({
      providers: {
        [providerName]: {
          ...body.provider,
          models: [{ ...body.model, id: modelId }],
        },
      },
    }, null, 2), "utf8");

    const modelRuntime = await ModelRuntime.create({ modelsPath });
    const loadError = modelRuntime.getError();
    if (loadError) return { status: 200, body: { ok: false, error: loadError } };

    const model = modelRuntime.getModel(providerName, modelId);
    if (!model) return { status: 200, body: { ok: false, error: `Model not found: ${providerName}/${modelId}` } };

    // A status check, not getAuth(): the request resolves auth itself, so a `!command` key runs once.
    if (!modelRuntime.getProviderAuthStatus(providerName).configured) {
      return { status: 200, body: { ok: false, error: `No API key found for "${providerName}"` } };
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), TEST_TIMEOUT_MS);
    let status: number | undefined;
    const startedAt = Date.now();

    try {
      // The runtime adds the auth, models.json and session headers a chat request gets
      // (opencode.ai refuses a request without x-opencode-session). One fresh id per probe.
      const message = await modelRuntime.completeSimple(model, {
        messages: [{
          role: "user",
          content: "Reply with OK only.",
          timestamp: Date.now(),
        }],
      }, {
        sessionId: randomUUID(),
        maxTokens: 16,
        timeoutMs: TEST_TIMEOUT_MS,
        maxRetries: 0,
        cacheRetention: "none",
        signal: controller.signal,
        onResponse: (response) => { status = response.status; },
      });

      const latencyMs = Date.now() - startedAt;
      if (message.stopReason === "error" || message.stopReason === "aborted") {
        return {
          status: 200,
          body: {
            ok: false,
            error: message.errorMessage ?? (controller.signal.aborted ? "Test timed out" : "Model returned an error"),
            latencyMs,
            status,
          },
        };
      }

      return {
        status: 200,
        body: {
          ok: true,
          latencyMs,
          status,
          responseText: getAssistantText(message).slice(0, 300),
        },
      };
    } finally {
      clearTimeout(timeout);
    }
  } catch (error) {
    return { status: 500, body: { ok: false, error: error instanceof Error ? error.message : String(error) } };
  } finally {
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// models-config/discover
// ---------------------------------------------------------------------------

const DISCOVERY_TIMEOUT_MS = 20_000;

function hasHeader(headers: Headers, name: string): boolean {
  return headers.has(name);
}

function buildHeaders(api: string, apiKey: string | undefined, configured: Record<string, string>): Headers {
  const headers = new Headers(configured);
  if (!hasHeader(headers, "accept")) headers.set("Accept", "application/json");
  if (!apiKey) return headers;

  if (api === "anthropic-messages") {
    if (!hasHeader(headers, "x-api-key")) headers.set("x-api-key", apiKey);
    if (!hasHeader(headers, "anthropic-version")) headers.set("anthropic-version", "2023-06-01");
  } else if (api === "google-generative-ai") {
    if (!hasHeader(headers, "x-goog-api-key")) headers.set("x-goog-api-key", apiKey);
  } else if (!hasHeader(headers, "authorization")) {
    headers.set("Authorization", `Bearer ${apiKey}`);
  }
  return headers;
}

/** POST /api/models-config/discover */
export async function modelsDiscover(body: Record<string, unknown>): Promise<StatusBody> {
  try {
    const providerName = typeof body.providerName === "string" ? body.providerName.trim() : "";
    if (!providerName) return { status: 400, body: { error: "providerName is required" } };
    if (!isRecord(body.provider)) return { status: 400, body: { error: "provider is required" } };

    const provider = body.provider as { baseUrl?: unknown; apiKey?: unknown; api?: unknown; [key: string]: unknown };
    const baseUrl = typeof provider.baseUrl === "string" ? provider.baseUrl.trim() : "";
    if (!baseUrl) return { status: 400, body: { error: "Base URL is required" } };
    const api = typeof provider.api === "string" && provider.api ? provider.api : "openai-completions";

    let endpoint: URL;
    try {
      endpoint = buildModelsListUrl(baseUrl, api);
    } catch {
      return { status: 400, body: { error: "Base URL is invalid" } };
    }

    const auth = await resolveModelDiscoveryAuth(providerName, provider);
    if (typeof provider.apiKey === "string" && provider.apiKey.trim() && !auth.apiKey) {
      return { status: 400, body: { error: `No API key found for "${providerName}"` } };
    }

    const response = await fetch(endpoint, {
      headers: buildHeaders(api, auth.apiKey, auth.headers),
      signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS),
    });
    const responseText = await response.text();
    if (!response.ok) {
      return {
        status: 502,
        body: {
          error: responseText.slice(0, 500) || `Upstream returned HTTP ${response.status}`,
          status: response.status,
        },
      };
    }

    let payload: unknown;
    try {
      payload = JSON.parse(responseText);
    } catch {
      return { status: 502, body: { error: "Upstream model list was not valid JSON" } };
    }
    const models = parseDiscoveredModels(payload);
    if (models.length === 0) {
      return { status: 502, body: { error: "No models found in the upstream response" } };
    }

    return { status: 200, body: { models, endpoint: endpoint.toString() } };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const status = error instanceof DOMException && error.name === "TimeoutError" ? 504 : 500;
    return { status, body: { error: message } };
  }
}

// ---------------------------------------------------------------------------
// models-config/catalog
// ---------------------------------------------------------------------------

const MODELS_DEV_URL = "https://models.dev/api.json";
const CATALOG_TTL_MS = 60 * 60 * 1000;
const CATALOG_FETCH_TIMEOUT_MS = 15_000;

interface CatalogCache {
  entries: ModelCatalogEntry[];
  expiresAt: number;
  inFlight?: Promise<ModelCatalogEntry[]>;
}

declare global {
  var __piModelsDevCatalogCache: CatalogCache | undefined;
}

function getCatalogCache(): CatalogCache {
  return globalThis.__piModelsDevCatalogCache ??= { entries: [], expiresAt: 0 };
}

async function fetchCatalog(): Promise<ModelCatalogEntry[]> {
  const response = await fetch(MODELS_DEV_URL, {
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(CATALOG_FETCH_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`models.dev returned HTTP ${response.status}`);
  const entries = flattenModelsDevCatalog(await response.json());
  if (entries.length === 0) throw new Error("models.dev returned an empty catalog");
  return entries;
}

async function loadCatalog(): Promise<ModelCatalogEntry[]> {
  const cache = getCatalogCache();
  if (cache.entries.length > 0 && cache.expiresAt > Date.now()) return cache.entries;
  if (!cache.inFlight) {
    cache.inFlight = fetchCatalog().then((entries) => {
      cache.entries = entries;
      cache.expiresAt = Date.now() + CATALOG_TTL_MS;
      return entries;
    }).finally(() => {
      cache.inFlight = undefined;
    });
  }
  try {
    return await cache.inFlight;
  } catch (error) {
    if (cache.entries.length > 0) return cache.entries;
    throw error;
  }
}

/** GET /api/models-config/catalog?q=&provider=&limit= */
export async function modelsCatalog(query: string, provider: string, limit: number, baseUrl = ""): Promise<StatusBody> {
  try {
    const entries = await loadCatalog();
    const models = searchModelCatalog(entries, query, provider, limit);
    const recommendation = recommendModelCatalogPreset(entries, query, provider, baseUrl);
    return { status: 200, body: { models, recommendation, source: MODELS_DEV_URL } };
  } catch (error) {
    return { status: 502, body: { error: error instanceof Error ? error.message : String(error) } };
  }
}

// ---------------------------------------------------------------------------
// auth
// ---------------------------------------------------------------------------

/** GET /api/auth/providers — merged listing (upstream 602b1b6): oauth and
 *  api-key provider rows from one call; `providers` kept for older callers. */
export async function authProviders(): Promise<Record<string, unknown>> {
  const modelRuntime = await createModelRuntimeWithExtensions();
  const inputs = await collectProviderListingInputs(modelRuntime);
  const oauthProviders = buildOAuthProviderList(inputs);
  const apiKeyProviders = buildApiKeyProviderList(inputs);
  // Every runtime provider, not only those with a chat model: the Models
  // sidebar also labels a configured provider with no models (e.g. a
  // classifier-only built-in such as TypeSafe).
  const providerNames = Object.fromEntries(inputs.map((provider) => [provider.id, provider.name]));
  return { providers: oauthProviders, oauthProviders, apiKeyProviders, providerNames };
}

/** GET /api/auth/all-providers */
export async function authAllProviders(): Promise<Record<string, unknown>> {
  const modelRuntime = await createModelRuntimeWithExtensions();
  const providers = buildApiKeyProviderList(await collectProviderListingInputs(modelRuntime));
  return { providers };
}

/** GET /api/auth/api-key/[provider] */
export async function apiKeyStatus(provider: string): Promise<StatusBody> {
  const modelRuntime = await createModelRuntimeWithExtensions();
  const status = modelRuntime.getProviderAuthStatus(provider);
  const displayName = modelRuntime.getProvider(provider)?.name ?? provider;
  const models = modelRuntime.getModels(provider).length;
  return { status: 200, body: { provider, displayName, configured: status.configured, source: status.source, models } };
}

/** POST /api/auth/api-key/[provider] { apiKey, serverUrl? } — serverUrl is the llama.cpp router URL. */
export async function apiKeySet(provider: string, apiKey: unknown, serverUrl?: unknown): Promise<StatusBody> {
  try {
    const llama = provider === LLAMA_CPP_PROVIDER_ID;
    if (typeof apiKey !== "string" || (!llama && !apiKey.trim())) {
      return { status: 400, body: { error: "apiKey is required" } };
    }
    const routerUrl = llama && typeof serverUrl === "string" ? URL.parse(serverUrl) : null;
    if (llama && (!routerUrl || !["http:", "https:"].includes(routerUrl.protocol))) {
      return { status: 400, body: { error: "Enter an http or https llama.cpp router URL" } };
    }
    const modelRuntime = await createModelRuntimeWithExtensions();
    const apiKeyAuth = modelRuntime.getProvider(provider)?.auth.apiKey;
    if (!apiKeyAuth?.login) {
      throw new Error(`${provider} does not support API key login`);
    }
    const hadModel = await hasAvailableModel(modelRuntime);
    let keySubmitted = false;
    const credential = await apiKeyAuth.login({
      signal: new AbortController().signal,
      notify: () => {},
      prompt: async (prompt) => {
        if (routerUrl && prompt.type === "text") return routerUrl.href;
        if (prompt.type === "select") {
          const keyOption = prompt.options.find((option) => option.id === "api-key" || option.id === "bearer-token");
          if (keyOption) return keyOption.id;
          throw new Error(`${provider} requires interactive authentication setup`);
        }
        if (!keySubmitted && prompt.type === "secret") {
          keySubmitted = true;
          return llama ? apiKey : apiKey.trim();
        }
        throw new Error(`${provider} requires additional authentication settings`);
      },
    });
    await storeProviderCredential(provider, credential);
    invalidateModelsCache();
    if (llama) {
      const catalog = await refreshModelCatalogs({ providers: [provider] });
      return { status: 200, body: { success: true, catalog } };
    }
    // The shared runtime reads the key just stored on its next refresh.
    const defaultModel = await saveProviderDefaultAfterAuth(await getModelRuntimeWithExtensions(), provider, hadModel);
    if (defaultModel) invalidateModelsCache();
    return { status: 200, body: { success: true, ...(defaultModel ? { defaultModel } : {}) } };
  } catch (error) {
    return { status: 500, body: { error: String(error) } };
  }
}

/** DELETE /api/auth/api-key/[provider] */
export async function apiKeyDelete(provider: string): Promise<StatusBody> {
  try {
    const removal = await removeStoredCredentialIfType(provider, "api_key");
    if (removal.status === "type_mismatch") {
      return { status: 409, body: { error: `${provider} is authenticated with OAuth, not an API key` } };
    }
    invalidateModelsCache();
    return { status: 200, body: { success: true } };
  } catch (error) {
    return { status: 500, body: { error: String(error) } };
  }
}

/** POST /api/auth/logout/[provider] */
export async function authLogout(provider: string): Promise<StatusBody> {
  const modelRuntime = await createModelRuntimeWithExtensions();
  if (!modelRuntime.getProvider(provider)?.auth.oauth) {
    return { status: 400, body: { error: `Unknown provider: ${provider}` } };
  }
  const removal = await removeStoredCredentialIfType(provider, "oauth");
  if (removal.status === "type_mismatch") {
    return { status: 409, body: { error: `${provider} is authenticated with an API key, not OAuth` } };
  }
  invalidateModelsCache();
  return { status: 200, body: { ok: true } };
}

// ---------------------------------------------------------------------------
// auth login (push channel replaces SSE)
// ---------------------------------------------------------------------------

// In-memory registry: loginToken -> resolve/reject for the manualCodeInput promise
declare global {
  var __piLoginCallbacks: Map<string, { resolve: (v: string) => void; reject: (e: Error) => void }> | undefined;
}

function getCallbackRegistry() {
  if (!globalThis.__piLoginCallbacks) globalThis.__piLoginCallbacks = new Map();
  return globalThis.__piLoginCallbacks;
}

/** POST /api/auth/login/[provider] (manual code reply) */
export async function authLoginCode(provider: string, token: string, code: string): Promise<StatusBody> {
  if (!token || !code) {
    return { status: 400, body: { error: "token and code required" } };
  }
  const registry = getCallbackRegistry();
  const callbacks = registry.get(token);
  if (!callbacks) {
    return { status: 404, body: { error: "No pending login for token" } };
  }
  if (!token.startsWith(`${provider}-`)) {
    return { status: 400, body: { error: "Token does not match provider" } };
  }
  callbacks.resolve(code);
  registry.delete(token);
  return { status: 200, body: { ok: true, provider } };
}

export type AuthLoginFrame = { event: string; data: Record<string, unknown> };

/**
 * Port of the login SSE stream as a push session. Frames carry the same
 * payload shapes the renderer already handles (auth/prompt_request/
 * select_request/device_code/progress/success/cancelled/error).
 */
export async function authLoginStart(
  provider: string,
  push: (frame: AuthLoginFrame) => void,
  registerCleanup: (cleanup: () => void) => void,
): Promise<void> {
  const modelRuntime = await createModelRuntimeWithExtensions();
  if (!modelRuntime.getProvider(provider)?.auth.oauth) {
    push({ event: "error", data: { type: "error", message: `Unknown provider: ${provider}` } });
    return;
  }

  const registry = getCallbackRegistry();
  const activeTokens = new Set<string>();
  let pendingManualRequest: { token: string; promise: Promise<string> } | undefined;

  const createClientInputRequest = () => {
    const token = `${provider}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    activeTokens.add(token);

    const promise = new Promise<string>((resolvePromise, rejectPromise) => {
      registry.set(token, {
        resolve: (value) => {
          activeTokens.delete(token);
          registry.delete(token);
          resolvePromise(value);
        },
        reject: (error) => {
          activeTokens.delete(token);
          registry.delete(token);
          rejectPromise(error);
        },
      });
    });

    return { token, promise };
  };

  const getManualInputRequest = () => {
    if (!pendingManualRequest) {
      pendingManualRequest = createClientInputRequest();
      pendingManualRequest.promise
        .finally(() => {
          pendingManualRequest = undefined;
        })
        .catch(() => {});
    }
    return pendingManualRequest;
  };

  const cleanup = () => {
    for (const token of activeTokens) {
      registry.get(token)?.reject(new Error("Login cancelled"));
      registry.delete(token);
    }
    activeTokens.clear();
  };
  registerCleanup(cleanup);

  const abort = new AbortController();
  abort.signal.addEventListener("abort", cleanup);
  registerCleanup(() => abort.abort());

  try {
    // pi-ai LoginOptions: OpenAI's ChatGPT flow requires this installation's
    // stable device ID (agent host `urn:uuid:<uuid>`); pi keeps it as `deviceId`
    // in the global settings.json, so the TUI and this app sign in as the same
    // host. `flush()` waits for that first write.
    const loginOptions = createLoginOptions();
    const hadModel = await hasAvailableModel(modelRuntime);
    await modelRuntime.login(provider, "oauth", {
      prompt: async (prompt: AuthPrompt) => {
        const request = prompt.type === "manual_code"
          ? getManualInputRequest()
          : createClientInputRequest();
        if (prompt.type === "select") {
          push({
            event: "select_request",
            data: {
              type: "select_request",
              message: prompt.message,
              options: prompt.options,
              token: request.token,
            },
          });
        } else {
          push({
            event: "prompt_request",
            data: {
              type: "prompt_request",
              message: prompt.message,
              placeholder: prompt.placeholder ?? null,
              token: request.token,
            },
          });
        }
        return request.promise;
      },
      notify: (event: AuthEvent) => {
        if (event.type === "auth_url") {
          const request = getManualInputRequest();
          push({
            event: "auth",
            data: {
              type: "auth",
              url: event.url,
              instructions: event.instructions ?? null,
              token: request.token,
            },
          });
        } else if (event.type === "device_code") {
          push({
            event: "device_code",
            data: {
              type: "device_code",
              userCode: event.userCode,
              verificationUri: event.verificationUri,
              intervalSeconds: event.intervalSeconds ?? null,
              expiresInSeconds: event.expiresInSeconds ?? null,
            },
          });
        } else if (event.type === "info") {
          push({
            event: "info",
            data: {
              type: "info",
              message: event.message,
              links: (event.links ?? []).map((link) => ({ url: link.url, label: link.label ?? null })),
            },
          });
        } else {
          push({ event: "progress", data: { type: "progress", message: event.message } });
        }
      },
      signal: abort.signal,
    }, {
      ...loginOptions.options,
      agentName: "Pi Agent App",
    });
    await loginOptions.flush();

    // login() refreshed this runtime's catalog with the new credential.
    const defaultModel = await saveProviderDefaultAfterAuth(modelRuntime, provider, hadModel);
    invalidateModelsCache();
    push({ event: "success", data: { type: "success", ...(defaultModel ? { defaultModel } : {}) } });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg !== "Login cancelled") {
      push({ event: "error", data: { type: "error", message: msg } });
    } else {
      push({ event: "cancelled", data: { type: "cancelled" } });
    }
  } finally {
    cleanup();
  }
}

// ---------------------------------------------------------------------------
// app-update — GitHub Releases source (spec Q13)
// ---------------------------------------------------------------------------

const RELEASES_LATEST_URL = "https://api.github.com/repos/looluo/pi-agent-electron/releases/latest";
const UPDATE_CACHE_TTL_MS = 12 * 60 * 60 * 1000;
const UPDATE_FETCH_TIMEOUT_MS = 5_000;

interface AppUpdateCache {
  value?: Record<string, unknown>;
  expiresAt: number;
  inFlight?: Promise<Record<string, unknown>>;
}

declare global {
  var __piAppUpdateCache: AppUpdateCache | undefined;
}

function getUpdateCache(): AppUpdateCache {
  return globalThis.__piAppUpdateCache ??= { expiresAt: 0 };
}

async function fetchLatestRelease(): Promise<Record<string, unknown>> {
  const response = await fetch(RELEASES_LATEST_URL, {
    headers: { Accept: "application/vnd.github+json" },
    signal: AbortSignal.timeout(UPDATE_FETCH_TIMEOUT_MS),
  });
  if (response.status === 404) {
    // No releases published yet — report up-to-date instead of erroring.
    return { currentVersion: app.getVersion(), latestVersion: "", updateAvailable: false, releaseUrl: null };
  }
  if (!response.ok) throw new Error(`GitHub API returned HTTP ${response.status}`);

  const body = await response.json() as { tag_name?: unknown; html_url?: unknown };
  const tag = typeof body.tag_name === "string" ? body.tag_name.replace(/^v/, "") : "";
  const releaseUrl = typeof body.html_url === "string" ? body.html_url : null;
  if (!tag) throw new Error("Release has no tag_name");

  return {
    currentVersion: app.getVersion(),
    latestVersion: tag,
    updateAvailable: isNewerStableVersion(tag, app.getVersion()),
    releaseUrl: releaseUrl ?? getPiWebReleaseUrl(tag),
  };
}

export async function appUpdateStatus(): Promise<StatusBody> {
  if (process.env.PI_WEB_SKIP_VERSION_CHECK === "1" || isPiOffline()) {
    return {
      status: 200,
      body: { currentVersion: app.getVersion(), latestVersion: "", updateAvailable: false, releaseUrl: null },
    };
  }
  const cache = getUpdateCache();
  if (cache.value && cache.expiresAt > Date.now()) return { status: 200, body: cache.value };
  if (!cache.inFlight) {
    cache.inFlight = fetchLatestRelease().then((value) => {
      cache.value = value;
      cache.expiresAt = Date.now() + UPDATE_CACHE_TTL_MS;
      return value;
    }).finally(() => {
      cache.inFlight = undefined;
    });
  }
  try {
    return { status: 200, body: await cache.inFlight };
  } catch (error) {
    if (cache.value) return { status: 200, body: cache.value };
    return { status: 502, body: { error: error instanceof Error ? error.message : String(error) } };
  }
}
