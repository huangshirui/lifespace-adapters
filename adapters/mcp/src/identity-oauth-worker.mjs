import { projectCoreOperationCatalog, buildCoreOperation } from "./generic-operation-projection.mjs";
import { CONTENT_OPERATIONS, BATCH_OPERATIONS, delegationExecutionInputSchema, delegationExecutionArgumentProblem } from "./delegation-arguments.mjs";

// New Identity-owned OAuth MCP Resource Server. Not the retired Access
// Managed OAuth Preview. This layer never exchanges CF Access assertions,
// forwards public OAuth access tokens to Core, or grants User delegation.
const MCP_PATH_PATTERN = /^\/mcp\/mcp_[a-f0-9]{32}$/u;
const META_PATH = "/.well-known/oauth-protected-resource";
const MAX_BODY_BYTES = 65536;
const MAX_RESULT_BYTES = 131072;
const MAX_CATALOG_BYTES = 2 * 1024 * 1024;
const MAX_DISCOVERED_MODELS = 32;
const MAX_TOKEN_LENGTH = 1024;
const VERSION = "2025-11-25";
const MODERN_VERSION = "2026-07-28";
const SUPPORTED_VERSIONS = [MODERN_VERSION, VERSION];
const SERVER_INFO = Object.freeze({ name: "lifespace-identity-oauth-mcp", version: "0.4.0-candidate" });

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store", ...headers },
  });
}

function validHttpsOrigin(value) {
  if (typeof value !== "string" || value.length > 512) return null;
  try {
    const u = new URL(value);
    if (u.protocol !== "https:" || u.username || u.password || u.hash
      || u.search || u.pathname !== "/" || u.hostname.includes("*")) return null;
    return u.origin;
  } catch { return null; }
}

export function oauthResourceConfig(env, requestUrl) {
  const issuer = validHttpsOrigin(env?.MCP_OAUTH_ISSUER);
  if (!issuer) return null;
  // One private Adapter Worker can serve every Core-issued mcp_* Server through
  // Core's verified same-origin ingress. The Resource is the exact request path,
  // never a Client-supplied header/body parameter or untrusted hostname.
  const dynamicOrigin = env?.MCP_RESOURCE_ORIGIN === undefined
    ? null : validHttpsOrigin(env.MCP_RESOURCE_ORIGIN);
  if (env?.MCP_RESOURCE_ORIGIN !== undefined) {
    if (!dynamicOrigin || env.MCP_RESOURCE_URI !== undefined || !requestUrl) return null;
    let incoming;
    try { incoming = new URL(requestUrl); } catch { return null; }
    if (incoming.origin !== dynamicOrigin || incoming.username || incoming.password
      || incoming.hash || incoming.search) return null;
    const path = incoming.pathname.startsWith(META_PATH + "/mcp/")
      ? incoming.pathname.slice(META_PATH.length) : incoming.pathname;
    if (!MCP_PATH_PATTERN.test(path)) return null;
    return {
      issuer, resource: dynamicOrigin + path, origin: dynamicOrigin, path,
      metadata: dynamicOrigin + META_PATH + path,
    };
  }
  // Legacy single-resource candidate remains available only for isolated
  // synthetic tests; production-style multi-Server routing uses the above.
  const resource = typeof env?.MCP_RESOURCE_URI === "string" ? env.MCP_RESOURCE_URI : "";
  let resourceUrl;
  try { resourceUrl = new URL(resource); } catch { return null; }
  if (resource.length > 1024 || resourceUrl.protocol !== "https:"
    || resourceUrl.username || resourceUrl.password || resourceUrl.hash || resourceUrl.search
    || !MCP_PATH_PATTERN.test(resourceUrl.pathname) || resourceUrl.href !== resource
    || resourceUrl.hostname.includes("*")) return null;
  return { issuer, resource, origin: resourceUrl.origin, path: resourceUrl.pathname,
    metadata: resourceUrl.origin + META_PATH + resourceUrl.pathname };
}

// Core is the only MCP Server config authority. The public Core ingress
// replaces this advisory header before its private Service Binding call.
// No field here grants OAuth, Agent or User authority; execution still passes
// Identity + Core's current Scope, Grants and exact operation checks.
function resourceScopes(request) {
  const hint = request.headers.get("x-lifespace-mcp-scope-ceiling");
  return hint === "resources:read resources:write"
    ? ["resources:read", "resources:write"] : ["resources:read"];
}

function challenge(config, request, extra = "") {
  return "Bearer resource_metadata=\"" + config.metadata
    + "\", scope=\"" + resourceScopes(request).join(" ") + "\"" + extra;
}

function authFailure(config, request, error = "invalid_token") {
  return json({ error: "OAuth authorization required" }, 401, {
    "www-authenticate": challenge(config, request, ", error=\"" + error + "\""),
  });
}

function insufficientScope(config, request) {
  return json({ error: "insufficient_scope" }, 403, {
    "www-authenticate": challenge(config, request, ", error=\"insufficient_scope\""),
  });
}

function validatedOAuthClientId(value) {
  if (typeof value !== "string" || value.length > 256) return false;
  if (/^ocli_[A-Za-z0-9_-]+$/u.test(value)) return true;
  // This is the exact identifier from Identity's authenticated token
  // introspection, NOT a user-provided URL to fetch from the Adapter.
  let uri;
  try { uri = new URL(value); } catch { return false; }
  if (uri.protocol !== "https:" || uri.href !== value
    || uri.username || uri.password || uri.search || uri.hash || uri.port
    || uri.pathname === "/" || uri.hostname.includes("*")) return false;
  const labels = uri.hostname.toLowerCase().split(".");
  if (labels.length < 2 || labels.some(label => !label || label.length > 63
    || label.startsWith("-") || label.endsWith("-"))
    || !/^[a-z]{2,63}$/u.test(labels[labels.length - 1])) return false;
  return true;
}

export function validateIntrospection(data, config) {
  if (!data || data.active !== true) return { error: "invalid_token" };
  if (data.resource !== config.resource || !Number.isSafeInteger(data.exp)
    || data.exp <= Math.floor(Date.now() / 1000)) return { error: "invalid_token" };
  if (!validatedOAuthClientId(data.client_id)
    || !/^oaz_[a-zA-Z0-9_-]+$/u.test(data.authorization_id || "")
    || !/^usr_[a-zA-Z0-9_-]+$/u.test(data.sub || "")
    || !/^app_[a-zA-Z0-9_-]+$/u.test(data.application_id || "")
    || !/^spc_[a-zA-Z0-9_-]+$/u.test(data.space_id || "")
    || !/^agt_[a-zA-Z0-9_-]+$/u.test(data.agent_id || "")) return { error: "invalid_token" };
  if (typeof data.scope !== "string" || data.scope.length > 500) return { error: "invalid_token" };
  const scopes = data.scope.split(/\s+/u).filter(Boolean);
  if (new Set(scopes).size !== scopes.length || scopes.some(s => ![
    "resources:read", "resources:write", "resources:manage",
  ].includes(s))) return { error: "invalid_token" };
  if (!scopes.includes("resources:read")) return { error: "insufficient_scope" };
  if (typeof data.allow_user_authorization !== "boolean") return { error: "invalid_token" };
  return {
    // This is context, not Core authority. It must never be turned into a
    // trusted Principal, Actor or Delegation without an Identity/Core bridge.
    context: Object.freeze({
      clientId: data.client_id, authorizationId: data.authorization_id,
      userId: data.sub, applicationId: data.application_id,
      spaceId: data.space_id, agentId: data.agent_id, scopes: Object.freeze(scopes),
      mayRequestDelegation: data.allow_user_authorization,
    }),
  };
}

async function verifyOAuthToken(request, config, env) {
  const header = request.headers.get("authorization") || "";
  if (!/^Bearer lsp_oat_[A-Za-z0-9_-]+$/u.test(header)
    || header.length > MAX_TOKEN_LENGTH + 7) return { error: "invalid_token" };
  const secret = env?.OAUTH_RESOURCE_SERVER_SECRET;
  if (typeof secret !== "string" || secret.length < 32
    || !env?.IDENTITY || typeof env.IDENTITY.fetch !== "function") {
    return { error: "resource_unavailable" };
  }
  let response;
  try {
    response = await env.IDENTITY.fetch("https://identity.internal/oauth/introspect", {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        "x-lifespace-resource-secret": secret,
      },
      body: new URLSearchParams({
        token: header.slice(7), resource: config.resource,
      }),
    });
  } catch {
    return { error: "resource_unavailable" };
  }
  if (response.status !== 200) return { error: "resource_unavailable" };
  const payload = await response.json().catch(() => null);
  return validateIntrospection(payload, config);
}

function validateExecutionData(data, authorized) {
  if (data?.tokenType !== "Bearer"
    || typeof data.accessToken !== "string"
    || data.accessToken.length > 5000
    || !/^eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/u.test(data.accessToken)
    || !["resources:read", "resources:read resources:write"].includes(data.scope)
    || data.scope.split(" ").some(scope => !authorized.context.scopes.includes(scope))
    || !Number.isSafeInteger(data.expiresIn) || data.expiresIn < 1 || data.expiresIn > 60
    || data.applicationId !== authorized.context.applicationId
    || data.agentId !== authorized.context.agentId
    || data.spaceId !== authorized.context.spaceId) {
    return { error: "IDENTITY_EXECUTION_INVALID_RESPONSE" };
  }
  return { token: data.accessToken };
}

// Private Identity 0.19.0 opt-in. No credential or permission is cached,
// and Core still verifies the execution JWT and all live authority.
async function combinedExecution(request, config, env) {
  const secret = env?.OAUTH_RESOURCE_SERVER_SECRET;
  if (typeof secret !== "string" || secret.length < 32
    || typeof env?.IDENTITY?.fetch !== "function") return { error: "resource_unavailable" };
  let response;
  try {
    response = await env.IDENTITY.fetch("https://identity.internal/oauth/execution-tokens", {
      method:"POST",headers:{"content-type":"application/json","x-lifespace-resource-secret":secret},
      body:JSON.stringify({token:request.headers.get("authorization").slice(7),
        resource:config.resource,includeContext:true}),
    });
  } catch {return {error:"resource_unavailable"};}
  const result=await response.json().catch(()=>null);
  // Exact old-contract response for the unsupported opt-in only. Never
  // retry a revoked token, scope denial, malformed success or outage.
  if(response.status===400&&result?.error==="invalid_request")return {legacy:true};
  if(response.status===401&&result?.error==="invalid_token")return {error:"invalid_token"};
  if(response.status===403&&result?.error==="insufficient_scope")return {error:"insufficient_scope"};
  if(response.status!==200)return {error:"resource_unavailable"};
  const data=result?.data;
  const authorized=validateIntrospection(data?.context,config);
  if(authorized.error)return {error:"resource_unavailable"};
  const execution=validateExecutionData(data,authorized);
  if(execution.error||data.scope!==data.context.scope
    ||data.allowUserAuthorization!==authorized.context.mayRequestDelegation)
    return {error:"resource_unavailable"};
  return {authorized,execution};
}

async function coreExecution(authorized, request, config, env, delegationId = null) {
  if (!env?.CORE || typeof env.CORE.fetch !== "function"
    || !env?.IDENTITY || typeof env.IDENTITY.fetch !== "function") {
    return { error: "CORE_EXECUTION_NOT_CONFIGURED" };
  }
  // Only Identity owns OAuth → Core Agent execution translation. The public
  // OAuth token is sent solely to Identity, never to Core or browser JS.
  const secret = env.OAUTH_RESOURCE_SERVER_SECRET;
  const token = request.headers.get("authorization").slice(7);
  let response;
  try {
    response = await env.IDENTITY.fetch("https://identity.internal/oauth/execution-tokens", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-lifespace-resource-secret": secret,
      },
      body: JSON.stringify({ token, resource: config.resource,
        ...(delegationId ? { delegationId } : {}) }),
    });
  } catch { return { error: "IDENTITY_EXECUTION_UNAVAILABLE" }; }
  if (response.status !== 200) return { error: "IDENTITY_EXECUTION_DENIED" };
  const result = await response.json().catch(() => null);
  return validateExecutionData(result?.data, authorized);
}

// Enforce the byte budget while consuming the stream, not after buffering
// the entire response. Never trust Content-Length or return partial JSON.
async function readBoundedCoreResult(response, limit) {
  if (!response.body) return { raw: "" };
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const parts = [];
  let bytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > limit) {
        // Do not block the error path on cancellation of the upstream stream.
        void reader.cancel().catch(() => {});
        return { error: "CORE_RESULT_TOO_LARGE" };
      }
      parts.push(decoder.decode(value, { stream: true }));
    }
    parts.push(decoder.decode());
    return { raw: parts.join("") };
  } catch {
    return { error: "CORE_UNAVAILABLE" };
  } finally {
    reader.releaseLock();
  }
}

async function coreJson(env, coreToken, path, method = "GET", body, delegationId = null, trustedResource = null, targetDelegationId = null) {
  const recordGet = method === "GET" && /^\/api\/v1\/spaces\/spc_[A-Za-z0-9_-]+\/models\/[a-z][a-z0-9_]{1,62}\/records\/rec_[A-Za-z0-9_-]+$/u.test(path);
  const mutationPath = /^\/api\/v1\/spaces\/spc_[A-Za-z0-9_-]+\/models\/[a-z][a-z0-9_]{1,62}\/records(?:\/rec_[A-Za-z0-9_-]+)?$/u.test(path)
    && (method === "POST" && path.endsWith("/records") || ["PATCH", "DELETE"].includes(method) && !path.endsWith("/records"));
  const oauthRequest = /^\/api\/v1\/spaces\/spc_[A-Za-z0-9_-]+\/oauth-delegation-requests(?:\/arq_[a-f0-9]{32})?$/u.test(path)
    && (method === "POST" && path.endsWith("/oauth-delegation-requests")
      || method === "GET" && /\/arq_[a-f0-9]{32}$/u.test(path));
  const catalogUrl=new URL("https://core.internal"+path);
  const catalogParams=catalogUrl.searchParams;
  const catalogModel=catalogParams.get("modelKey"),catalogOperation=catalogParams.get("operation"),catalogMode=catalogParams.get("mode"),includeBatch=catalogParams.get("includeBatch");
  const validCatalogFilter=!catalogUrl.search||(
    [...catalogParams.keys()].every(k=>k==="modelKey"||k==="operation"||k==="mode"||k==="includeBatch")
    &&catalogParams.getAll("modelKey").length<=1&&catalogParams.getAll("operation").length<=1
    &&catalogParams.getAll("mode").length<=1&&catalogParams.getAll("includeBatch").length<=1
    &&(includeBatch===null||(includeBatch==="true"&&!trustedResource&&!delegationId&&catalogMode===null))
    &&(catalogMode===null||catalogMode==="delegation_request"||(catalogMode==="configuration"&&Boolean(trustedResource)&&!delegationId))
    &&(catalogMode==="delegation_request"||catalogMode==="configuration"||catalogModel!==null||includeBatch==="true")
    &&(catalogModel===null||/^[a-z][a-z0-9_]{1,62}$/u.test(catalogModel))
    &&(catalogOperation===null||(catalogModel!==null&&/^(query|get|create|update|delete|batch_create|batch_update|batch_delete|file_read|file_upload|content_list|content_create|content_update|content_delete|content_file_read|content_file_upload|relation_create|relation_get|relation_query|relation_delete|action:[a-z][a-z0-9_-]{0,62})$/u.test(catalogOperation))));
  const genericCatalog = /^\/api\/v1\/spaces\/spc_[A-Za-z0-9_-]+\/_discovery\/operations$/u.test(catalogUrl.pathname)
    && method==="GET"&&validCatalogFilter&&!catalogUrl.hash;
  const genericCommand = /^\/api\/v1\/spaces\/spc_[A-Za-z0-9_-]+\/_operations\/op_[a-f0-9]{64}\/invoke$/u.test(path)
    && method==="POST";
  // Canonical Core Authority eligibility, not MCP operation discovery.
  const eligibilityUrl=new URL("https://core.internal"+path);
  const eligibilityParams=eligibilityUrl.searchParams;
  const eligibilityModel=eligibilityParams.get("modelKey"),eligibilityOperation=eligibilityParams.get("operation");
  const eligibilityQueryValid=[...eligibilityParams.keys()].every(k=>k==="modelKey"||k==="operation")
    &&eligibilityParams.getAll("modelKey").length<=1&&eligibilityParams.getAll("operation").length<=1
    &&(eligibilityModel===null||DELEGATION_MODEL.test(eligibilityModel))
    &&(eligibilityOperation===null||(eligibilityModel!==null&&delegatedOp(eligibilityOperation)));
  const authorityEligibility=method==="GET"&&!delegationId
    &&/^\/api\/v1\/spaces\/spc_[A-Za-z0-9_-]+\/_authority\/delegation-eligibility$/u.test(eligibilityUrl.pathname)
    &&eligibilityQueryValid&&!eligibilityUrl.hash;
  // Person routes are a documented Kernel transport exception. The Agent
  // never chooses a trusted channel; this bridge is reachable only with a
  // signed represented User token and explicit Core Delegation selector.
  const personUrl = new URL("https://core.internal"+path);
  const personCollection=/^\/api\/v1\/spaces\/spc_[A-Za-z0-9_-]+\/people$/u.test(personUrl.pathname);
  const personRecord=/^\/api\/v1\/spaces\/spc_[A-Za-z0-9_-]+\/people\/per_[A-Za-z0-9_-]+$/u.test(personUrl.pathname);
  const personQuerySafe=[...personUrl.searchParams.keys()].every(k=>["q","limit","cursor"].includes(k));
  const delegatedPerson = Boolean(delegationId) && personQuerySafe
    && ((method==="GET" && (personCollection || personRecord))
      || (method==="POST" && personCollection && !personUrl.search)
      || (["PATCH","DELETE"].includes(method) && personRecord && !personUrl.search))
    && (!personUrl.search || (method==="GET" && personCollection));
  const delegatedAction = Boolean(delegationId) && method==="POST"
    && /^\/api\/v1\/spaces\/spc_[A-Za-z0-9_-]+\/models\/[a-z][a-z0-9_]{1,62}\/records\/rec_[A-Za-z0-9_-]+\/actions\/[a-z][a-z0-9_-]{0,62}$/u.test(path);
  const delegatedFileRead=Boolean(delegationId)&&method==="POST"
    && /^\/api\/v1\/spaces\/spc_[A-Za-z0-9_-]+\/models\/[a-z][a-z0-9_]{1,62}\/records\/rec_[A-Za-z0-9_-]+\/file-downloads$/u.test(path);
  const delegatedFileUpload=Boolean(delegationId)&&method==="POST"
    && /^\/api\/v1\/spaces\/spc_[A-Za-z0-9_-]+\/models\/[a-z][a-z0-9_]{1,62}\/file-uploads(?:\/upl_[a-f0-9]{32}\/complete)?$/u.test(path);
  const delegatedBatch=Boolean(delegationId)&&!trustedResource&&method==="POST"
    && /^\/api\/v1\/spaces\/spc_[A-Za-z0-9_-]+\/models\/batch$/u.test(path);
  const relationUrl=new URL("https://core.internal"+path);
  const relationPath=/^\/api\/v1\/spaces\/spc_[A-Za-z0-9_-]+\/semantic-relations(?:\/(rel_[A-Za-z0-9_-]+))?$/u.exec(relationUrl.pathname);
  const delegatedRelation=Boolean(relationPath&&delegationId&&targetDelegationId&&!trustedResource
    &&DELEGATION_ID.test(targetDelegationId)&&targetDelegationId!==delegationId&&!relationUrl.hash
    &&(method==="GET"&&[...relationUrl.searchParams.keys()].every(k=>
      ["sourceModelKey","sourceRecordId","targetModelKey","targetRecordId","predicate","limit","cursor","hydrate"].includes(k))
      ||!relationUrl.search&&(method==="POST"&&!relationPath[1]||method==="DELETE"&&relationPath[1])));
  if(targetDelegationId&&!delegatedRelation)return {error:"CORE_PATH_REJECTED"};
  if (!delegatedBatch && !delegatedRelation && !delegatedFileUpload && !delegatedFileRead && !genericCatalog && !authorityEligibility && !genericCommand && !delegatedAction && !delegatedPerson && !oauthRequest && !recordGet && !mutationPath && !/^\/api\/v1\/(me\/_discovery\/inventory|spaces\/spc_[A-Za-z0-9_-]+\/(?:_discovery\/models\/(?:batch|[a-z][a-z0-9_-]*)|models\/[a-z][a-z0-9_-]*\/records\/query))$/u.test(path)) {
    return { error: "CORE_PATH_REJECTED" };
  }
  let response;
  try {
    response = await env.CORE.fetch("https://core.internal" + path, {
      method, headers: {
        authorization: "Bearer " + coreToken,
        ...(delegationId ? { "x-lifespace-delegation-id": delegationId } : {}),
        ...(delegatedRelation ? {"x-lifespace-target-delegation-id":targetDelegationId}:{}),
        ...(trustedResource ? { "x-lifespace-mcp-resource": trustedResource } : {}),
        accept: "application/json",
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  } catch { return { error: "CORE_UNAVAILABLE" }; }
  if (!response.ok) {
    if(genericCatalog&&includeBatch==="true"&&response.status===400)return {error:"CORE_BATCH_DISCOVERY_UNSUPPORTED"};
    // An invalid Canonical Query is a caller error, not a Core outage.
    // Never forward Core's raw error body: it may contain private details.
    if ((genericCommand || delegatedBatch || delegatedRelation || delegatedFileUpload || delegatedFileRead || delegatedAction || delegatedPerson || path.endsWith("/records/query") || mutationPath)
      && (response.status === 400 || response.status === 422)) {
      const errorCode = (genericCommand || delegatedBatch || delegatedRelation || delegatedFileUpload || delegatedFileRead || delegatedAction || delegatedPerson)
        ? "INVALID_OPERATION_ARGUMENTS" : mutationPath ? "INVALID_MUTATION_ARGUMENTS" : "INVALID_QUERY_ARGUMENTS";
      // A canonical Core input error, after successful current authorization,
      // may expose a bounded field path. Never forward arbitrary Core error text,
      // Provider diagnostics, policy denials, or record existence.
      let fieldProblem;
      if (mutationPath && delegationId) {
        try {
          const raw = await response.text();
          if (raw.length <= 4096) {
            const error = JSON.parse(raw)?.error;
            const details = error?.details;
            if ((["INVALID_RESOURCE", "VALIDATION_ERROR"].includes(error?.code)
                || (error?.code==="INVALID_REQUEST" && details?.fieldPath==="data.version"
                  && ["FIELD_REQUIRED","FIELD_INVALID_VALUE"].includes(details?.reasonCode)))
              && details && typeof details === "object" && !Array.isArray(details)
              && /^data\.[a-z][A-Za-z0-9]{0,62}$/u.test(details.fieldPath ?? "")
              && ["FIELD_REQUIRED","FIELD_UNKNOWN","FIELD_UNAVAILABLE","FIELD_READ_ONLY",
                "FIELD_IMMUTABLE","FIELD_INVALID_ENUM","FIELD_INVALID_VALUE"].includes(details.reasonCode)
              && typeof details.repair === "string" && details.repair.length <= 180
              && /^[A-Za-z0-9 .,';*_-]+$/u.test(details.repair)) {
              fieldProblem = {fieldPath:details.fieldPath,reasonCode:details.reasonCode,repair:details.repair};
            }
          }
        } catch { /* malformed/unexpected Core detail stays opaque */ }
      }
      return {error:errorCode,...(fieldProblem?{fieldProblem}:{})};
    }
    if ((genericCommand || delegatedAction || delegatedPerson || mutationPath) && response.status === 409) return { error: "RECORD_VERSION_CONFLICT" };
    // Do not forward private Core response bodies. Map status to stable,
    // intentionally coarse error categories; hidden records stay hidden.
    return { error: response.status === 401 || response.status === 403
      ? "CORE_PERMISSION_DENIED"
      : response.status === 404 ? "CORE_NOT_FOUND"
      : response.status === 409 ? "RECORD_VERSION_CONFLICT"
      : response.status === 429 ? "CORE_RATE_LIMITED"
      : "CORE_UNAVAILABLE" };
  }
  if (response.status === 204) return { payload: { data: { deleted: true } } };
  // Full authorized operation catalogs carry many independent input schemas.
  // Only this exact unfiltered GET receives the catalog budget; filtered
  // descriptors, eligibility metadata and business results keep 128 KiB.
  const limit = genericCatalog && !catalogModel && !catalogOperation && !catalogMode
    ? MAX_CATALOG_BYTES : MAX_RESULT_BYTES;
  const result = await readBoundedCoreResult(response, limit);
  if (result.error) return result;
  let payload;
  try { payload = JSON.parse(result.raw); } catch { return { error: "CORE_INVALID_RESPONSE" }; }
  return { payload };
}

// These selectors are protocol name parsing, not a derivation of permissions
// or Core's opaque reference. Core owns the current filtered descriptors.
function toolSelector(name){
  const simple=/^lifespace\.(query|get|create|update|delete|batch_create|batch_update|batch_delete|file_read|file_upload|content_list|content_create|content_update|content_delete|content_file_read|content_file_upload)\.([a-z][a-z0-9_]{1,62})$/u.exec(name);
  if(simple)return {modelKey:simple[2],operation:simple[1]};
  const action=/^lifespace\.action\.([a-z][a-z0-9_]{1,62})\.([a-z][a-z0-9_-]{0,62})$/u.exec(name);
  return action?{modelKey:action[1],operation:"action:"+action[2]}:null;
}
async function currentToolProjection(env,coreToken,selectedSpace,filter){
  const path="/api/v1/spaces/"+encodeURIComponent(selectedSpace)+"/_discovery/operations"
    +(filter?"?"+new URLSearchParams(filter).toString():"");
  let response=await coreJson(env,coreToken,path);
  if(response.error==="CORE_BATCH_DISCOVERY_UNSUPPORTED"&&filter?.includeBatch==="true")
    response=await coreJson(env,coreToken,path.split("?")[0]);
  if(response.error)return response;
  try{return {projected:projectCoreOperationCatalog(response.payload?.data,selectedSpace)};}
  catch{return {error:"CORE_OPERATION_CATALOG_INVALID"};}
}

// This is a UI protocol transport, never a Delegation authority. The user
// approves only on the independent LifeSpace Account website.
const DELEGATION_MODEL = /^[a-z][a-z0-9_]{1,62}$/u;
const DELEGATION_ID = /^dlg_[A-Za-z0-9_-]+$/u;
const REQUEST_ID = /^arq_[a-f0-9]{32}$/u;
const RELATION_OPS=["relation_create","relation_get","relation_query","relation_delete"];
const DELEGATED_OPS = ["get", "query", "create", "update", "delete", "file_read", "file_upload",...RELATION_OPS,...CONTENT_OPERATIONS];
const READ_DELEGATED_OPS=["query","get","file_read","content_list","content_file_read","relation_get","relation_query"];
const DELEGATED_ACTION = /^action:([a-z][a-z0-9_-]{0,62})$/u;
const delegatedOp = value => typeof value === "string"
  && (DELEGATED_OPS.includes(value) || DELEGATED_ACTION.test(value));
const delegatedExecutionOp=value=>delegatedOp(value)||BATCH_OPERATIONS.includes(value);
const delegatedOpSchema = {oneOf:[
  {type:"string",enum:DELEGATED_OPS},
  {type:"string",pattern:"^action:[a-z][a-z0-9_-]{0,62}$"},
]};
// MCP 2026-07-28 URL elicitation is a protocol UX, never a new authority
// source. MRTR returns immediately; only a later authenticated retry can
// read Core's user-approved Delegation. No browser callback or token is trusted.
const ELICITATION_KEY="lifespace_account_approval";
function urlElicitationCapable(params,modern) {
  const url=params?._meta?.["io.modelcontextprotocol/clientCapabilities"]?.elicitation?.url;
  return modern && !!url && typeof url==="object" && !Array.isArray(url);
}
function safeApprovalUrl(raw,requestId) {
  try {
    const url=new URL(raw);
    return url.protocol==="https:" && !url.username && !url.password
      && !url.hash && url.pathname==="/delegation"
      && url.searchParams.size===1 && url.searchParams.get("request_id")===requestId
      && !["localhost","127.0.0.1"].includes(url.hostname)
      ? url.href : null;
  } catch{return null;}
}
function stableJson(value) {
  if(Array.isArray(value))return "["+value.map(stableJson).join(",")+"]";
  if(value && typeof value==="object")return "{"+Object.keys(value).sort()
    .map(k=>JSON.stringify(k)+":"+stableJson(value[k])).join(",")+"}";
  return JSON.stringify(value);
}
function base64url(bytes) {
  let text="";for(const byte of bytes)text+=String.fromCharCode(byte);
  return btoa(text).replaceAll("+","-").replaceAll("/","_").replace(/=+$/u,"");
}
function unbase64url(text) {
  if(typeof text!=="string"||!/^[A-Za-z0-9_-]{1,2048}$/u.test(text))return null;
  try {return Uint8Array.from(atob(text.replaceAll("-","+").replaceAll("_","/")
    .padEnd(Math.ceil(text.length/4)*4,"=")),c=>c.charCodeAt(0));}
  catch{return null;}
}
async function mrtrKey(env) {
  const secret=env?.OAUTH_RESOURCE_SERVER_SECRET;
  if(typeof secret!=="string"||secret.length<32)throw Error("MRTR secret unavailable");
  return crypto.subtle.importKey("raw",new TextEncoder().encode(secret),
    {name:"HMAC",hash:"SHA-256"},false,["sign","verify"]);
}
function stateBinding(auth,config,args,encoded) {
  const c=auth.context;
  return "lifespace-url-elicitation-v1\n"+encoded+"\n"
    +stableJson({authorizationId:c.authorizationId,clientId:c.clientId,
      userId:c.userId,applicationId:c.applicationId,spaceId:c.spaceId,
      agentId:c.agentId,resource:config.resource,arguments:args});
}
async function signApprovalState(env,auth,config,args,pending) {
  const approvalUrl=safeApprovalUrl(pending.approvalUrl,pending.id);
  if(!REQUEST_ID.test(pending.id||"") || pending.status!=="pending" || !approvalUrl)
    return null;
  const exp=Math.min(Date.now()+600000,Date.parse(pending.expiresAt)||Date.now()+600000);
  if(exp<=Date.now())return null;
  const payload={v:1,id:pending.id,url:approvalUrl,exp};
  const encoded=base64url(new TextEncoder().encode(JSON.stringify(payload)));
  const key=await mrtrKey(env);
  const mac=await crypto.subtle.sign("HMAC",key,
    new TextEncoder().encode(stateBinding(auth,config,args,encoded)));
  return encoded+"."+base64url(new Uint8Array(mac));
}
async function verifyApprovalState(env,auth,config,args,state) {
  if(typeof state!=="string"||state.length>2800)return null;
  const [encoded,signature,...extra]=state.split(".");
  if(extra.length||!encoded||!signature)return null;
  const mac=unbase64url(signature);
  const data=unbase64url(encoded);
  if(!mac||mac.length!==32||!data)return null;
  const key=await mrtrKey(env);
  if(!await crypto.subtle.verify("HMAC",key,mac,
    new TextEncoder().encode(stateBinding(auth,config,args,encoded))))return null;
  let payload;try{payload=JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(data));}
  catch{return null;}
  if(!payload||payload.v!==1||!REQUEST_ID.test(payload.id||"")
    ||!Number.isSafeInteger(payload.exp)||Date.now()>=payload.exp
    ||!safeApprovalUrl(payload.url,payload.id))return null;
  return payload;
}
function approvalInputRequired(id,state,pending,modern) {
  const detail=pending.operations?.map(op=>op.modelKey+" · "+op.operation).join("、")
    ??pending.modelKey+" · "+pending.operation;
  return rpcResult(id,{
    resultType:"input_required",
    requestState:state,
    inputRequests:{
      [ELICITATION_KEY]:{
        method:"elicitation/create",
        params:{mode:"url",url:pending.url,
          message:"在 LifeSpace Account 网页确认 "+detail+" 的用户委托。确认后客户端可重新提交原工具调用；网页同意不直接授予权限。"},
      },
    },
  },modern);
}
function delegationStatusMatches(payload,requestId,args,auth,config) {
  const c=auth.context;
  const exact=Array.isArray(args.operations)
    ? Array.isArray(payload?.operations) && payload.operations.length===args.operations.length
      && payload.operations.every((op,i)=>op.modelKey===args.operations[i]?.modelKey
        && op.operation===args.operations[i]?.operation
        && (!Object.hasOwn(op,"delegationId")||DELEGATION_ID.test(op.delegationId)))
      && payload.modelKey===undefined && payload.operation===undefined
    : payload?.modelKey===args.modelKey && payload.operation===args.operation
      && payload.operations===undefined;
  return payload?.id===requestId && exact && payload.reason===args.reason.trim()
    && payload.applicationId===c.applicationId && payload.agentId===c.agentId
    && payload.spaceId===c.spaceId && payload.clientId===c.clientId
    && payload.resource===config.resource
    && ["pending","approved","denied","expired"].includes(payload.status);
}
function oauthToolSecurity() {
  // A Delegation Tool can request a read or write operation. Announce its
  // baseline read Scope; a write request triggers a scoped OAuth step-up.
  const securitySchemes=[{type:"oauth2",scopes:["resources:read"]}];
  return {securitySchemes,_meta:{securitySchemes:structuredClone(securitySchemes)}};
}
function userDelegationTools() {
  return [
    { name:"lifespace.discover_user_delegation",
      ...oauthToolSecurity(),
      title:"Discover LifeSpace User Delegation Eligibility",
      description:"List current Model operations eligible to request independent User approval, even without direct Agent Data Grant. This is non-authorizing metadata only, not executable tools, input schemas, or record data. Use request_user_delegation and execute_user_delegation separately.",
      annotations:{readOnlyHint:true,destructiveHint:false,idempotentHint:true,openWorldHint:false},
      inputSchema:{type:"object",additionalProperties:false,properties:{
        modelKey:{type:"string",pattern:"^[a-z][a-z0-9_]{1,62}$"},operation:delegatedOpSchema,
      },dependentRequired:{operation:["modelKey"]}},
    },
    { name: "lifespace.request_user_delegation",
      ...oauthToolSecurity(),
      title: "Request LifeSpace User Delegation",
      description: "Ask the signed-in user to approve either one Agent operation or a bounded set of 2-64 operations across at most 8 distinct models in one LifeSpace Account confirmation. Every operation gets a separate exact Delegation ID; a single approval never broadens an individual operation. Do not request each operation separately if one task needs a combined authorization. No authority until explicit approval.",
      inputSchema: {type:"object",additionalProperties:false,required:["reason"],
        properties:{
          modelKey:{type:"string",pattern:"^[a-z][a-z0-9_]{1,62}$"},
          operation:delegatedOpSchema,
          operations:{type:"array",minItems:2,maxItems:64,description:"At most eight distinct model keys per request",items:{type:"object",
            additionalProperties:false,required:["modelKey","operation"],properties:{
              modelKey:{type:"string",pattern:"^[a-z][a-z0-9_]{1,62}$"},
              operation:delegatedOpSchema,
            }}},
          reason:{type:"string",minLength:4,maxLength:250},
        },
        oneOf:[{required:["modelKey","operation"]},{required:["operations"]}]},
    },
    { name: "lifespace.user_delegation_status",
      ...oauthToolSecurity(),
      title: "Check LifeSpace Delegation Approval",
      description: "Check a pending or decided User Delegation request. A single-operation request returns delegationId; a combined request returns operations with one separately bound delegationId for each approved operation.",
      inputSchema:{type:"object",additionalProperties:false,required:["requestId"],
        properties:{requestId:{type:"string",pattern:"^arq_[a-f0-9]{32}$"}}},
    },
    { name:"lifespace.describe_user_delegation",
      ...oauthToolSecurity(),
      title:"Describe Approved LifeSpace Operation",
      description:"Get the current canonical input schema for one already-approved exact operation, including required fields, types and version when applicable. Use before constructing execute_user_delegation arguments. For Native Batch use batch_create, batch_update or batch_delete with the matching base operation approval. Does not consume a single use, request approval, read records or grant authority.",
      annotations:{readOnlyHint:true,destructiveHint:false,idempotentHint:true,openWorldHint:false},
      inputSchema:{type:"object",additionalProperties:false,required:["delegationId","modelKey","operation"],
        properties:{delegationId:{type:"string",pattern:"^dlg_[A-Za-z0-9_-]+$"},
          modelKey:{type:"string",pattern:"^[a-z][a-z0-9_]{1,62}$"},operation:{oneOf:[{type:"string",enum:[...DELEGATED_OPS,...BATCH_OPERATIONS]},{type:"string",pattern:"^action:[a-z][a-z0-9_-]{0,62}$"}]}}},
    },
    { name: "lifespace.execute_user_delegation",
      ...oauthToolSecurity(),
      title: "Execute Account-Approved LifeSpace User Delegation",
      description: "Execute an exact Core model operation under a Delegation independently approved by the signed-in LifeSpace Account User. Account selects one-use, bounded time-limited repeat, or until-revoked lifetime; the Agent cannot choose or widen it. Native/Person and Provider-backed External operations stay restricted by current OAuth, User/Agent, Space, Model and policy authority; Core rejects revoked, expired, used, or cross-operation Delegations. External one-use write authority is consumed before the single Provider attempt, including on failure; repeated grants permit independently authorized attempts without exactly-once guarantees. For file_read, provide top-level recordId and data.fieldKey + data.fileId (linked File); Core returns a short-lived direct download URL. For file_upload, use data.phase=begin with fieldKey, optional data.recordId, name, contentType and size; PUT directly using the returned URL and headers, then data.phase=complete with uploadId. Upload requires timed or until-revoked Delegation and does not grant record mutation. After complete, preserve the returned fil_* ID: if subsequent create/update fails, repair its model fields and reuse the same File ID rather than uploading again. For relation_create/get/query/delete, obtain the canonical input from describe_user_delegation and supply the separately approved target get Delegation as targetDelegationId. Relation deletion removes only the edge. For Native Batch, request approval of the matching base create/update/delete, then describe and execute batch_create/batch_update/batch_delete with the same delegationId and canonical data.operations. Multiple items require repeatable approval; one-use never grants multiple writes. Before creating or updating, call describe_user_delegation with the matching approved selector to obtain the current canonical input schema. Send only the required mutation metadata and changed fields for PATCH where the returned contract specifies this; never guess model-specific fields or enums. Treat signed URLs as secrets; do not persist or share them.",
      annotations:{readOnlyHint:false,destructiveHint:true,idempotentHint:false,openWorldHint:false},
      inputSchema:delegationExecutionInputSchema(),
    },
  ];
}
function delegatedCoreOperation(spaceId, args) {
  if (!args || typeof args !== "object" || Array.isArray(args)
    || Object.keys(args).some(k => !["delegationId","targetDelegationId","modelKey","operation","recordId","entryId","data"].includes(k))
    || !DELEGATION_ID.test(args.delegationId||"") || !DELEGATION_MODEL.test(args.modelKey||"")
    || !delegatedExecutionOp(args.operation)) return null;
  const id=args.recordId;
  if(CONTENT_OPERATIONS.includes(args.operation)){
    if(delegationExecutionArgumentProblem(args))return null;
    const root="/api/v1/spaces/"+encodeURIComponent(spaceId)+"/models/"+encodeURIComponent(args.modelKey)+"/records/"+encodeURIComponent(id)+"/content";
    const op=args.operation,data=args.data??{};
    if(op==="content_list"){
      if(Object.keys(data).some(k=>!["limit","cursor"].includes(k)))return null;
      const q=new URLSearchParams();
      if(data.limit!==undefined){if(!Number.isSafeInteger(data.limit)||data.limit<1||data.limit>100)return null;q.set("limit",String(data.limit));}
      if(data.cursor!==undefined){if(typeof data.cursor!=="string"||!data.cursor||data.cursor.length>1024)return null;q.set("cursor",data.cursor);}
      return {method:"GET",path:root+(q.size?"?"+q:"")};
    }
    if(op==="content_create")return {method:"POST",path:root,body:data};
    if(op==="content_update"||op==="content_delete")return {method:op==="content_update"?"PATCH":"DELETE",path:root+"/"+encodeURIComponent(args.entryId),body:data};
    if(op==="content_file_read")return {method:"POST",path:root+"/"+encodeURIComponent(args.entryId)+"/file-download"};
    if(op==="content_file_upload"){
      if(data.phase==="begin"&&Object.keys(data).every(k=>["phase","name","contentType","size"].includes(k))){
        const {phase,...payload}=data;return {method:"POST",path:root+"/file-uploads",body:payload};
      }
      if(data.phase==="complete"&&Object.keys(data).length===2&&typeof data.uploadId==="string"&&/^upl_[a-f0-9]{32}$/u.test(data.uploadId))
        return {method:"POST",path:root+"/file-uploads/"+encodeURIComponent(data.uploadId)+"/complete"};
      return null;
    }
    return null;
  }
  if(args.entryId!==undefined)return null;
  if(BATCH_OPERATIONS.includes(args.operation)){
    if(delegationExecutionArgumentProblem(args))return null;
    return {method:"POST",path:"/api/v1/spaces/"+encodeURIComponent(spaceId)+"/models/batch",body:args.data};
  }
  if(RELATION_OPS.includes(args.operation)){
    if(id!==undefined||args.modelKey==="person"||typeof args.targetDelegationId!=="string"
      ||!DELEGATION_ID.test(args.targetDelegationId)||args.targetDelegationId===args.delegationId
      ||!args.data||typeof args.data!=="object"||Array.isArray(args.data))return null;
    const data=args.data,op=args.operation;
    const relation="/api/v1/spaces/"+encodeURIComponent(spaceId)+"/semantic-relations";
    const validRef=ref=>ref&&typeof ref==="object"&&!Array.isArray(ref)
      &&Object.keys(ref).sort().join(",")==="kind,modelKey,recordId"&&ref.kind==="record"
      &&typeof ref.modelKey==="string"&&DELEGATION_MODEL.test(ref.modelKey)
      &&typeof ref.recordId==="string"&&/^rec_[A-Za-z0-9_-]+$/u.test(ref.recordId);
    const validHydrate=value=>value===undefined||["source","target","both"].includes(value);
    if(op==="relation_create"||op==="relation_query"){
      if(!validRef(data.source)||!validRef(data.target)||data.source.modelKey!==args.modelKey)return null;
      if(data.predicate!==undefined&&(typeof data.predicate!=="string"||!DELEGATION_MODEL.test(data.predicate)))return null;
      if(op==="relation_create")return Object.keys(data).sort().join(",")==="predicate,source,target"
        ?{method:"POST",path:relation,body:data}:null;
      if(Object.keys(data).some(k=>!["source","target","predicate","limit","cursor","hydrate"].includes(k))
        ||!validHydrate(data.hydrate)||data.limit!==undefined&&(!Number.isSafeInteger(data.limit)||data.limit<1||data.limit>100)
        ||data.cursor!==undefined&&(typeof data.cursor!=="string"||data.cursor.length>2048))return null;
      const params=new URLSearchParams({sourceModelKey:data.source.modelKey,sourceRecordId:data.source.recordId,
        targetModelKey:data.target.modelKey,targetRecordId:data.target.recordId});
      for(const key of ["predicate","limit","cursor","hydrate"])if(data[key]!==undefined)params.set(key,String(data[key]));
      return {method:"GET",path:relation+"?"+params.toString()};
    }
    if(typeof data.relationId!=="string"||!/^rel_[A-Za-z0-9_-]+$/u.test(data.relationId))return null;
    const path=relation+"/"+encodeURIComponent(data.relationId);
    if(op==="relation_delete")return Object.keys(data).length===1?{method:"DELETE",path}:null;
    if(Object.keys(data).some(k=>!["relationId","hydrate"].includes(k))||!validHydrate(data.hydrate))return null;
    return {method:"GET",path:path+(data.hydrate?"?"+new URLSearchParams({hydrate:data.hydrate}).toString():"")};
  }
  if(args.targetDelegationId!==undefined)return null;
  if (args.modelKey === "person") {
    const person="/api/v1/spaces/"+encodeURIComponent(spaceId)+"/people";
    const isPersonId=typeof id==="string" && /^per_[A-Za-z0-9_-]+$/u.test(id);
    const data=args.data;
    if (args.operation==="query") {
      if (id!==undefined || (data!==undefined && (!data||typeof data!=="object"||Array.isArray(data))))return null;
      const query=data||{};
      if (Object.keys(query).some(k=>!["search","limit","cursor"].includes(k)))return null;
      const params=new URLSearchParams();
      if (query.search!==undefined) {
        if (typeof query.search!=="string"||!query.search.trim()||query.search.length>100)return null;
        params.set("q",query.search);
      }
      if (query.limit!==undefined) {
        if (!Number.isSafeInteger(query.limit)||query.limit<1||query.limit>100)return null;
        params.set("limit",String(query.limit));
      }
      if (query.cursor!==undefined) {
        if (typeof query.cursor!=="string"||!query.cursor||query.cursor.length>2048)return null;
        params.set("cursor",query.cursor);
      }
      return {method:"GET",path:person+(params.size?"?"+params.toString():"")};
    }
    if (args.operation==="get")return isPersonId&&data===undefined
      ?{method:"GET",path:person+"/"+encodeURIComponent(id)}:null;
    if (args.operation==="create")return id===undefined&&data
      &&typeof data==="object"&&!Array.isArray(data)
      ?{method:"POST",path:person,body:data}:null;
    if (!["update","delete"].includes(args.operation)||!isPersonId||!data
      ||typeof data!=="object"||Array.isArray(data)
      ||!Number.isSafeInteger(data.version)||data.version<1)return null;
    return {method:args.operation==="update"?"PATCH":"DELETE",
      path:person+"/"+encodeURIComponent(id),body:data};
  }
  const base="/api/v1/spaces/" + encodeURIComponent(spaceId)
    + "/models/" + encodeURIComponent(args.modelKey) + "/records";
  const action=DELEGATED_ACTION.exec(args.operation);
  if (action) {
    if (!/^rec_[A-Za-z0-9_-]+$/u.test(id||"") || !args.data
      || typeof args.data!=="object" || Array.isArray(args.data)
      || !Number.isSafeInteger(args.data.version) || args.data.version<1) return null;
    return {method:"POST",path:base+"/"+encodeURIComponent(id)+"/actions/"
      +encodeURIComponent(action[1]),body:args.data};
  }
  if (args.operation === "file_upload") {
    const data=args.data;
    if(id!==undefined||!data||typeof data!=="object"||Array.isArray(data))return null;
    const uploadBase=base.slice(0,-8)+"/file-uploads";
    if(data.phase==="begin"){
      if(Object.keys(data).some(k=>!["phase","fieldKey","recordId","name","contentType","size"].includes(k)))return null;
      const {phase,...payload}=data;
      return {method:"POST",path:uploadBase,body:payload};
    }
    if(data.phase==="complete"&&Object.keys(data).length===2
      &&typeof data.uploadId==="string"&&/^upl_[a-f0-9]{32}$/u.test(data.uploadId))
      return {method:"POST",path:uploadBase+"/"+encodeURIComponent(data.uploadId)+"/complete"};
    return null;
  }
  if (args.operation === "file_read") {
    if (!/^rec_[A-Za-z0-9_-]+$/u.test(id||"") || !args.data
      || typeof args.data!=="object" || Array.isArray(args.data)
      || Object.keys(args.data).some(k=>!["fieldKey","fileId"].includes(k))
      || !/^[a-z][A-Za-z0-9]{0,62}$/u.test(args.data.fieldKey||"")
      || !/^fil_[a-f0-9]{32}$/u.test(args.data.fileId||"")) return null;
    return {method:"POST",path:base+"/"+encodeURIComponent(id)+"/file-downloads",body:args.data};
  }
  if (args.operation === "get") {
    if (!/^rec_[A-Za-z0-9_-]+$/u.test(id||"") || args.data!==undefined) return null;
    return {method:"GET",path:base+"/"+encodeURIComponent(id)};
  }
  if (args.operation === "query") {
    if (id!==undefined || !args.data || typeof args.data!=="object" || Array.isArray(args.data)) return null;
    return {method:"POST",path:base+"/query",body:args.data};
  }
  if (args.operation === "create") {
    if (id!==undefined || !args.data || typeof args.data!=="object" || Array.isArray(args.data)) return null;
    return {method:"POST",path:base,body:args.data};
  }
  if (!/^rec_[A-Za-z0-9_-]+$/u.test(id||"") || !args.data
    || typeof args.data!=="object" || Array.isArray(args.data)) return null;
  // Native optimistic version is a Core Model Contract rule, NOT an Adapter
  // assumption about every public model (External Provider models never
  // require the Native version). Core validates actual operation input.
  return {method:args.operation==="update"?"PATCH":"DELETE",path:base+"/"+encodeURIComponent(id),body:args.data};
}

// Resources are protocol views of current Core-owned semantic descriptors.
// A Resource URI is not permission; a fresh Core projection gates each read.
function authorizedModelResources(projected,spaceId) {
  const keys=new Set(Object.values(projected.bindings).map(b=>b.modelKey));
  return [...keys].sort().map(key=>({
    uri:"lifespace://spaces/"+spaceId+"/models/"+key,
    name:key,title:"LifeSpace model "+key,
    description:"Current Core-owned semantic descriptor for an authorized Space model",
    mimeType:"application/json",
  }));
}
function validOrigin(request, config) {
  const header = request.headers.get("origin");
  return header === null || header === config.origin;
}

// Legacy content stays unchanged, while successful Core results also expose
// an MCP structuredContent object (compatible with both protocol eras).
// No model-specific output schema is fabricated by this protocol adapter.
function coreToolResult(outcome, delegated = false) {
  if (outcome.error) {
    // Keep legacy text codes stable. Only caller-actionable generic guidance
    // is structured; untrusted Core error bodies and hidden identifiers never
    // cross this boundary.
    const repair={
      INVALID_MUTATION_ARGUMENTS:"The canonical model rejected data. Check the published Model Contract for required fields, types and enums; repair and retry. If a File was already uploaded, reuse its fil_* ID.",
      INVALID_OPERATION_ARGUMENTS:"Check the published operation input schema, the exact file field and identifiers; do not blindly retry an upload completion.",
      INVALID_QUERY_ARGUMENTS:"Check the canonical query contract and supported filters and pagination fields.",
      RECORD_VERSION_CONFLICT:"Read the current authorized record version before retrying an update.",
      CORE_PERMISSION_DENIED:"Recheck current authorization and Delegation status, including expiry or revocation; do not infer whether a hidden resource exists.",
      CORE_NOT_FOUND:"Recheck the supplied visible identifier and current authorization; resource existence is intentionally not disclosed.",
    }[outcome.error];
    // Some MCP clients surface only the first text item for isError tools.
    // Mirror strictly verified Core diagnostics into that legacy text as a
    // compatibility fallback. Never include raw Core messages or user values.
    const field=delegated&&repair&&outcome.fieldProblem?outcome.fieldProblem:null;
    const visibleText=field
      ? outcome.error+" at "+field.fieldPath+" ("+field.reasonCode+"): "+field.repair
      : outcome.error;
    return {isError:true,content:[{type:"text",text:visibleText}],
      ...(delegated&&repair?{structuredContent:{code:outcome.error,
        ...(field??{}),repair:field?.repair??repair}}:{})};
  }
  const value=outcome.payload?.data ?? outcome.payload ?? null;
  const structuredContent=value!==null && typeof value==="object"
    && !Array.isArray(value) ? value : {data:value};
  return {content:[{type:"text",text:JSON.stringify(value)}],
    structuredContent};
}
function rpcResult(id, result, modern = false) {
  return json({ jsonrpc: "2.0", id, result: modern
    ? {
      resultType: "complete", ...result,
      _meta: { ...result._meta, "io.modelcontextprotocol/serverInfo": SERVER_INFO },
    }
    : result });
}

function rpcError(id, code, message, status = 200, data) {
  return json({ jsonrpc: "2.0", id, error: {
    code, message, ...(data === undefined ? {} : { data }),
  } }, status);
}
// A missing write Scope on an otherwise authenticated Delegation is not a
// malformed Tool call. MCP-capable Clients may request an explicitly approved
// OAuth upgrade; neither this hint nor a refreshed Token grants Core authority.
function writeScopeStepUp(id, config, request, modern) {
  if (!resourceScopes(request).includes("resources:write"))
    return rpcError(id,-32602,"Write operation is not offered by this MCP Server");
  const required="resources:read resources:write";
  const value='Bearer resource_metadata="'+config.metadata
    +'", scope="'+required+'", error="insufficient_scope"'
    +', error_description="Reauthorize for the requested write operation"';
  // RFC 6750/MCP: HTTP 403 plus WWW-Authenticate is the universal step-up
  // signal. The MCP tool-result metadata also supports clients which inspect
  // mcp/www_authenticate within tools/call (without making it authoritative).
  const rpc=rpcResult(id,{isError:true,
    content:[{type:"text",text:"OAuth write Scope required; reauthorize to request it."}],
    _meta:{"mcp/www_authenticate":[value]}},modern);
  const headers=new Headers(rpc.headers);
  headers.set("www-authenticate",value);
  return new Response(rpc.body,{status:403,headers});
}

function decodeMcpName(raw) {
  if (typeof raw !== "string") return null;
  const prefix = "=?base64?", suffix = "?=";
  if (raw.startsWith(prefix) && raw.endsWith(suffix)) {
    const encoded = raw.slice(prefix.length, -suffix.length);
    if (!/^[A-Za-z0-9+/]+={0,2}$/u.test(encoded)) return null;
    try {
      return new TextDecoder("utf-8", { fatal: true })
        .decode(Uint8Array.from(atob(encoded), x => x.charCodeAt(0)));
    } catch { return null; }
  }
  if (raw.trim() !== raw || raw.startsWith(prefix)
    || [...raw].some(c => c.charCodeAt(0) < 0x20 || c.charCodeAt(0) > 0x7e)) return null;
  return raw;
}

function modernRequestError(request, message) {
  const version = request.headers.get("mcp-protocol-version");
  const params = message.params;
  const meta = params && typeof params === "object" && !Array.isArray(params) ? params._meta : null;
  const bodyVersion = meta && typeof meta === "object" ? meta["io.modelcontextprotocol/protocolVersion"] : null;
  const modern = version === MODERN_VERSION || bodyVersion === MODERN_VERSION;
  if (version && !SUPPORTED_VERSIONS.includes(version)) {
    return { modern: false, error: rpcError(message.id, -32022, "Unsupported protocol version", 400, {
      supported: SUPPORTED_VERSIONS, requested: version,
    }) };
  }
  if (!modern) return { modern: false };
  // 2026-07-28 has no session; every RPC carries its capabilities and
  // matching HTTP routing headers. Missing/mismatched metadata fails closed.
  if (version !== MODERN_VERSION || bodyVersion !== MODERN_VERSION
    || request.headers.get("mcp-method") !== message.method
    || !meta || typeof meta !== "object" || Array.isArray(meta)
    || !meta["io.modelcontextprotocol/clientCapabilities"]
    || typeof meta["io.modelcontextprotocol/clientCapabilities"] !== "object"
    || Array.isArray(meta["io.modelcontextprotocol/clientCapabilities"])) {
    return { modern: true, error: rpcError(message.id, -32020, "Header mismatch or missing modern request metadata", 400) };
  }
  if (message.method === "tools/call" || message.method === "resources/read") {
    const named=message.method==="tools/call"?params?.name:params?.uri;
    if (decodeMcpName(request.headers.get("mcp-name")) !== named) {
      return { modern: true, error: rpcError(message.id, -32020, "Mcp-Name header mismatch", 400) };
    }
  }
  return { modern: true };
}

async function parseMcpEnvelope(request) {
  if (!request.headers.get("content-type")?.toLowerCase().startsWith("application/json")) {
    return {error:json({ error: "Expected application/json" }, 415)};
  }
  const accept = request.headers.get("accept") || "";
  if (!accept.includes("application/json") || !accept.includes("text/event-stream")) {
    return {error:json({ error: "MCP Accept header is required" }, 406)};
  }
  const declared = Number(request.headers.get("content-length") || 0);
  if (!Number.isFinite(declared) || declared > MAX_BODY_BYTES) return {error:json({ error: "Request too large" }, 413)};
  // Bounded pre-auth transport parsing: only the method selects the Identity
  // operation. Never resolve any caller-supplied identity or authority here.
  let body="";
  const reader=request.body?.getReader();
  if(reader){
    const decoder=new TextDecoder();
    let bytes=0;
    try{
      while(true){
        const next=await reader.read();
        if(next.done)break;
        bytes+=next.value.byteLength;
        if(bytes>MAX_BODY_BYTES){
          await reader.cancel().catch(()=>undefined);
          return {error:json({error:"Request too large"},413)};
        }
        body+=decoder.decode(next.value,{stream:true});
      }
      body+=decoder.decode();
    }catch{return {error:rpcError(null,-32700,"Parse error",400)};}
    finally{reader.releaseLock();}
  }
  let message;
  try { message = JSON.parse(body); } catch { return {error:rpcError(null, -32700, "Parse error", 400)}; }
  if (!message || typeof message !== "object" || Array.isArray(message)
    || message.jsonrpc !== "2.0" || typeof message.method !== "string"
    || (message.id !== undefined && !(
      (typeof message.id === "string" && message.id.length <= 128)
      || (typeof message.id === "number" && Number.isFinite(message.id))
    ))) return {error:rpcError(null, -32600, "Invalid request", 400)};

  const checked=modernRequestError(request,message);
  return checked.error?{error:checked.error}:{message,modern:checked.modern};
}

// Opaque Agent credential transport. Omission of a selector means direct Agent
// authority, not represented User authority. Invalid selectors never fall back.
// No OAuth exchange, caller-supplied User ID or approval endpoint.
async function handleTrustedMcp(request,config,env,bearer){
  const space=request.headers.get("x-lifespace-space-id"),selector=request.headers.get("x-lifespace-delegation-id");
  if(!/^spc_[A-Za-z0-9_-]{1,128}$/u.test(space||"")||(selector!==null&&!/^dlg_[A-Za-z0-9_-]{1,128}$/u.test(selector)))
    return json({error:"Explicit Space and valid optional Delegation required"},403);
  if(typeof env?.CORE?.fetch!=="function")return json({error:"CORE_UNAVAILABLE"},503);
  const token=bearer.slice(7),base="/api/v1/spaces/"+encodeURIComponent(space);
  const envelope=await parseMcpEnvelope(request);
  // Authenticate every message including handshake, without exposing any
  // record or model schema to an invalid credential/selector. A targeted
  // lookup keeps initialization bounded; zero direct Grants are valid.
  const getProjection=async(filter)=>{
    const response=await coreJson(env,token,base+"/_discovery/operations"
      +(filter?"?"+new URLSearchParams(filter):""),"GET",undefined,selector,config.resource);
    if(response.error)return response;
    try{return {projected:projectCoreOperationCatalog(response.payload?.data,space)};}
    catch{return {error:"CORE_OPERATION_CATALOG_INVALID"};}
  };
  const authError=outcome=>json({error:outcome.error},
    outcome.error==="CORE_PERMISSION_DENIED"||outcome.error==="CORE_NOT_FOUND"?403:503);
  if(envelope.error){
    const check=await getProjection({modelKey:"mcp_context_probe"});
    return check.error?authError(check):envelope.error;
  }
  const {message,modern}=envelope;
  const validCall=message.method==="tools/call"&&message.params&&typeof message.params==="object"
    &&!Array.isArray(message.params)&&typeof message.params.name==="string"
    &&message.params.arguments&&typeof message.params.arguments==="object"&&!Array.isArray(message.params.arguments);
  const filter=validCall?toolSelector(message.params.name):null;
  const current=await getProjection(message.method==="tools/list"?undefined:filter||{modelKey:"mcp_context_probe"});
  if(current.error)return authError(current);
  if(!modern&&message.method==="notifications/initialized"&&message.id===undefined)return new Response(null,{status:202});
  if(message.id===undefined)return rpcError(null,-32600,"Unexpected notification",400);
  if(modern&&message.method==="server/discover")
    return rpcResult(message.id,{supportedVersions:SUPPORTED_VERSIONS,capabilities:{tools:{listChanged:false}},ttlMs:0,cacheScope:"private"},true);
  if(!modern&&message.method==="initialize")
    return rpcResult(message.id,{protocolVersion:VERSION,capabilities:{tools:{listChanged:false}},serverInfo:SERVER_INFO});
  if(!modern&&message.method==="ping")return rpcResult(message.id,{});
  if(message.method==="tools/list"){
    if(message.params&&(typeof message.params!=="object"||Array.isArray(message.params)
      ||Object.keys(message.params).some(key=>key!=="cursor"&&!(modern&&key==="_meta"))||message.params.cursor))
      return rpcError(message.id,-32602,"Unsupported pagination parameters");
    const tools=current.projected.tools.map(tool=>{
      // The opaque credential was explicitly configured; do not advertise
      // OAuth step-up on this separate authenticated transport.
      const {securitySchemes,_meta,...rest}=tool;
      return rest;
    });
    if(selector===null)tools.push({name:"lifespace.discover_capabilities",title:"Discover configured LifeSpace capabilities",
      description:"List configured model operation metadata bounded by this Agent credential, Application and MCP Server. This is not current User delegation eligibility or executable authority. No record data or operation schema is returned.",
      annotations:{readOnlyHint:true,destructiveHint:false,idempotentHint:true,openWorldHint:false},
      inputSchema:{type:"object",additionalProperties:false,properties:{modelKey:{type:"string",pattern:"^[a-z][a-z0-9_]{1,62}$"},operation:delegatedOpSchema},dependentRequired:{operation:["modelKey"]}}});
    return rpcResult(message.id,{tools,...(modern?{ttlMs:0,cacheScope:"private"}:{})},modern);
  }
  if(message.method!=="tools/call")return rpcError(message.id,-32601,"Method not found",modern?404:200);
  if(validCall&&selector===null&&message.params.name==="lifespace.discover_capabilities"){
    const args=message.params.arguments;
    if(message.params.requestState!==undefined||message.params.inputResponses!==undefined
      ||Object.keys(args).some(k=>!["modelKey","operation"].includes(k))
      ||(args.modelKey!==undefined&&(typeof args.modelKey!=="string"||!DELEGATION_MODEL.test(args.modelKey)))
      ||(args.operation!==undefined&&(!args.modelKey||!delegatedOp(args.operation))))
      return rpcError(message.id,-32602,"Invalid configuration discovery filter");
    const query=new URLSearchParams({mode:"configuration"});
    if(args.modelKey!==undefined)query.set("modelKey",args.modelKey);
    if(args.operation!==undefined)query.set("operation",args.operation);
    const result=await coreJson(env,token,base+"/_discovery/operations?"+query,"GET",undefined,null,config.resource);
    if(result.error)return rpcResult(message.id,coreToolResult(result),modern);
    const data=result.payload?.data,rows=data?.configuredOperations,seen=new Set();
    // A legacy or malformed catalog must not become non-authorizing metadata.
    if(!data||Object.keys(data).length!==1||!Array.isArray(rows)||rows.length>128||rows.some(row=>{
      if(!row||typeof row!=="object"||Array.isArray(row)||Object.keys(row).sort().join(",")!=="modelKey,operation,requiredScopes"
        ||typeof row.modelKey!=="string"||typeof row.operation!=="string"||!DELEGATION_MODEL.test(row.modelKey)||!delegatedOp(row.operation)
        ||(args.modelKey&&row.modelKey!==args.modelKey)||(args.operation&&row.operation!==args.operation)
        ||!Array.isArray(row.requiredScopes)||row.requiredScopes.length<1||row.requiredScopes.length>2
        ||row.requiredScopes[0]!=="resources:read"||new Set(row.requiredScopes).size!==row.requiredScopes.length
        ||row.requiredScopes.some(scope=>!["resources:read","resources:write"].includes(scope)))return true;
      const key=row.modelKey+":"+row.operation;
      if(seen.has(key))return true;seen.add(key);return false;
    }))return rpcResult(message.id,coreToolResult({error:"CORE_CONFIGURATION_CATALOG_INVALID"}),modern);
    return rpcResult(message.id,coreToolResult({payload:{data:{configuredOperations:rows}}}),modern);
  }
  if(!validCall||!filter||message.params.requestState!==undefined||message.params.inputResponses!==undefined)
    return rpcError(message.id,-32602,"Invalid Agent operation invocation");
  const binding=Object.hasOwn(current.projected.bindings,message.params.name)?current.projected.bindings[message.params.name]:undefined;
  if(!binding)return rpcError(message.id,-32602,"Tool is not in the currently authorized projection");
  let operation;
  try{operation=buildCoreOperation(binding,message.params.arguments);}
  catch{return rpcError(message.id,-32602,"Invalid arguments for current Core operation");}
  if(!operation.path.startsWith(base+"/"))return rpcError(message.id,-32602,"Selected Space mismatch");
  return rpcResult(message.id,coreToolResult(await coreJson(env,token,operation.path,operation.method,operation.body,selector,config.resource)),modern);
}

export async function handleIdentityOAuthMcp(request, env) {
  const url = new URL(request.url);
  if (env?.MCP_RESOURCE_ORIGIN !== undefined) {
    // An unrelated URL is not a resource, even in the private Worker.
    const path = url.pathname.startsWith(META_PATH + "/mcp/")
      ? url.pathname.slice(META_PATH.length) : url.pathname;
    if (!MCP_PATH_PATTERN.test(path)) return json({ error: "Not found" }, 404);
  }
  const config = oauthResourceConfig(env, request.url);
  if (!config) return json({ error: "Resource server unavailable" }, 503);
  if (url.origin !== config.origin) return json({ error: "Invalid resource host" }, 403);

  if ((url.pathname === META_PATH || url.pathname === META_PATH + config.path) && request.method === "GET") {
    return json({
      resource: config.resource,
      authorization_servers: [config.issuer],
      scopes_supported: resourceScopes(request),
      bearer_methods_supported: ["header"],
    }, 200, { "cache-control": "public, max-age=300" });
  }
  if (url.pathname !== config.path || url.search) return json({ error: "Not found" }, 404);
  if (!validOrigin(request, config)) return json({ error: "Invalid origin" }, 403);
  if (request.method !== "POST") return json({ error: "MCP requires POST" }, 405, { allow: "POST" });

  // Reject missing/malformed bearer before reading any body. For all other
  // requests the bounded envelope only chooses an authentication path;
  // protocol errors are returned only after authentication.
  const bearer=request.headers.get("authorization")||"";
  if(/^Bearer lsp_agt_[A-Za-z0-9_-]+$/u.test(bearer)&&bearer.length<=MAX_TOKEN_LENGTH+7)
    return handleTrustedMcp(request,config,env,bearer);
  if(!/^Bearer lsp_oat_[A-Za-z0-9_-]+$/u.test(bearer)||bearer.length>MAX_TOKEN_LENGTH+7)
    return authFailure(config,request);
  if(typeof env?.OAUTH_RESOURCE_SERVER_SECRET!=="string"||env.OAUTH_RESOURCE_SERVER_SECRET.length<32
    ||typeof env?.IDENTITY?.fetch!=="function")return json({error:"Resource authentication unavailable"},503);
  const envelope=await parseMcpEnvelope(request);
  const dataMethod=!envelope.error&&envelope.message.id!==undefined
    &&["tools/list","tools/call","resources/list","resources/read"].includes(envelope.message.method);
  const combined=dataMethod&&typeof env?.CORE?.fetch==="function"
    ?await combinedExecution(request,config,env):{legacy:true};
  const authorized=combined.legacy?await verifyOAuthToken(request,config,env)
    :combined.error?{error:combined.error}:combined.authorized;
  if (authorized.error === "resource_unavailable") return json({ error: "Resource authentication unavailable" }, 503);
  if (authorized.error === "insufficient_scope") return insufficientScope(config, request);
  if (authorized.error) return authFailure(config, request);
  if(envelope.error)return envelope.error;
  const {message,modern}=envelope;

  if (modern && message.id !== undefined && message.method === "server/discover") {
    return rpcResult(message.id, {
      supportedVersions: SUPPORTED_VERSIONS,
      capabilities: { tools: { listChanged: false },
        resources: { listChanged: false, subscribe: false } },
      ttlMs: 0, cacheScope: "private",
    }, true);
  }
  if (!modern && message.method === "notifications/initialized" && message.id === undefined) {
    return new Response(null, { status: 202 });
  }
  if (message.id === undefined) return rpcError(null, -32600, "Unexpected notification", 400);
  if (!modern && message.method === "initialize") {
    return rpcResult(message.id, {
      protocolVersion: VERSION,
      capabilities: { tools: { listChanged: false },
        resources: { listChanged: false, subscribe: false } },
      serverInfo: SERVER_INFO,
    });
  }
  if (!modern && message.method === "ping") return rpcResult(message.id, {});

  if (!["tools/list","tools/call","resources/list","resources/read"].includes(message.method)) {
    return rpcError(message.id, -32601, "Method not found", modern ? 404 : 200);
  }
  const execution = combined.execution ?? await coreExecution(authorized, request, config, env);
  if (execution.error) return json({ error: execution.error }, 503);

  if (message.method === "tools/list") {
    if (message.params && (typeof message.params !== "object" || Array.isArray(message.params)
      || Object.keys(message.params).some(key => key !== "cursor" && !(modern && key === "_meta")) || message.params.cursor)) {
      return rpcError(message.id, -32602, "Unsupported pagination parameters");
    }
    const current=await currentToolProjection(env,execution.token,authorized.context.spaceId,{includeBatch:"true"});
    if(current.error)return json({error:current.error},503);
    return rpcResult(message.id, { tools: [...current.projected.tools,
      ...(authorized.context.mayRequestDelegation ? userDelegationTools() : [])],
      ...(modern ? { ttlMs: 0, cacheScope: "private" } : {}) }, modern);
  }

  if (message.method==="resources/list") {
    if (message.params && (typeof message.params!=="object" || Array.isArray(message.params)
      || Object.keys(message.params).some(k=>k!=="cursor" && !(modern && k==="_meta"))
      || message.params.cursor))
      return rpcError(message.id,-32602,"Unsupported resource pagination parameters");
    const current=await currentToolProjection(env,execution.token,authorized.context.spaceId);
    if(current.error)return json({error:current.error},503);
    return rpcResult(message.id,{
      resources:authorizedModelResources(current.projected,authorized.context.spaceId),
      ...(modern?{ttlMs:0,cacheScope:"private"}:{}),
    },modern);
  }
  if (message.method==="resources/read") {
    if(!message.params || typeof message.params!=="object" || Array.isArray(message.params)
      || Object.keys(message.params).some(k=>k!=="uri" && !(modern && k==="_meta"))
      || typeof message.params.uri!=="string")
      return rpcError(message.id,-32602,"Invalid Resource URI");
    const match=/^lifespace:\/\/spaces\/(spc_[A-Za-z0-9_-]+)\/models\/([a-z][a-z0-9_]{1,62})$/u.exec(message.params.uri);
    if(!match||match[1]!==authorized.context.spaceId)return rpcError(message.id,-32602,"Resource unavailable");
    const current=await currentToolProjection(env,execution.token,authorized.context.spaceId,{modelKey:match[2]});
    if(current.error)return json({error:current.error},503);
    const resource=authorizedModelResources(current.projected,authorized.context.spaceId)
      .find(x=>x.uri===message.params.uri);
    if(!resource)return rpcError(message.id,-32602,"Resource unavailable");
    const path="/api/v1/spaces/"+encodeURIComponent(authorized.context.spaceId)
      +"/_discovery/models/"+encodeURIComponent(resource.name);
    const result=await coreJson(env,execution.token,path);
    if(result.error) {
      if(result.error==="CORE_NOT_FOUND"||result.error==="CORE_PERMISSION_DENIED")
        return rpcError(message.id,-32602,"Resource unavailable");
      return json({error:result.error},503);
    }
    const value=result.payload?.data;
    if(!value || typeof value!=="object" || Array.isArray(value)
      || value.key!==resource.name)return json({error:"CORE_RESOURCE_INVALID"},503);
    return rpcResult(message.id,{
      contents:[{uri:resource.uri,mimeType:"application/json",text:JSON.stringify(value)}],
      ...(modern?{ttlMs:0,cacheScope:"private"}:{}),
    },modern);
  }

  if (!message.params || typeof message.params !== "object" || Array.isArray(message.params)
    || typeof message.params.name !== "string"
    || !message.params.arguments || typeof message.params.arguments !== "object"
    || Array.isArray(message.params.arguments)) {
    return rpcError(message.id, -32602, "Invalid tool invocation");
  }
  if(message.params.name==="lifespace.discover_user_delegation"){
    if(!authorized.context.mayRequestDelegation)
      return rpcError(message.id,-32602,"User Delegation is disabled for this OAuth grant");
    const args=message.params.arguments;
    if(message.params.requestState!==undefined||message.params.inputResponses!==undefined
      ||Object.keys(args).some(k=>!["modelKey","operation"].includes(k))
      ||(args.modelKey!==undefined&&(typeof args.modelKey!=="string"||!DELEGATION_MODEL.test(args.modelKey)))
      ||(args.operation!==undefined&&(!args.modelKey||!delegatedOp(args.operation))))
      return rpcError(message.id,-32602,"Invalid Delegation discovery filter");
    const query=new URLSearchParams();
    if(args.modelKey!==undefined)query.set("modelKey",args.modelKey);
    if(args.operation!==undefined)query.set("operation",args.operation);
    const path="/api/v1/spaces/"+encodeURIComponent(authorized.context.spaceId)
      +"/_authority/delegation-eligibility"+(query.size?"?"+query.toString():"");
    const result=await coreJson(env,execution.token,path);
    if(result.error)return rpcResult(message.id,coreToolResult(result),modern);
    const data=result.payload?.data,rows=data?.eligibleOperations,seen=new Set();
    // A misconfigured Core must never leak executable schema/tool
    // metadata as user-approval eligibility. Fail closed on any shape drift.
    if(!data||Object.keys(data).length!==1||!Array.isArray(rows)||rows.length>128
      ||rows.some(row=>{
        if(!row||typeof row!=="object"||Array.isArray(row)
          ||Object.keys(row).sort().join(",")!=="modelKey,operation,requiredScopes"
          ||typeof row.modelKey!=="string"||typeof row.operation!=="string"
          ||!DELEGATION_MODEL.test(row.modelKey)||!delegatedOp(row.operation)
          ||(args.modelKey&&row.modelKey!==args.modelKey)||(args.operation&&row.operation!==args.operation)
          ||!Array.isArray(row.requiredScopes)||row.requiredScopes.length<1||row.requiredScopes.length>2
          ||row.requiredScopes[0]!=="resources:read"||new Set(row.requiredScopes).size!==row.requiredScopes.length
          ||row.requiredScopes.some(scope=>!["resources:read","resources:write"].includes(scope)||!authorized.context.scopes.includes(scope))
          ||(READ_DELEGATED_OPS.includes(row.operation)&&row.requiredScopes.length!==1)
          ||(["create","update","delete","file_upload","content_create","content_update","content_delete","content_file_upload","relation_create","relation_delete"].includes(row.operation)&&row.requiredScopes.length!==2))return true;
        const key=row.modelKey+":"+row.operation;
        if(seen.has(key))return true;
        seen.add(key);return false;
      }))return rpcResult(message.id,coreToolResult({error:"CORE_OPERATION_CATALOG_INVALID"}),modern);
    return rpcResult(message.id,coreToolResult({payload:{data:{eligibleOperations:rows}}}),modern);
  }
  if(message.params.name==="lifespace.describe_user_delegation"){
    if(!authorized.context.mayRequestDelegation)
      return rpcError(message.id,-32602,"User Delegation is disabled for this OAuth grant");
    const args=message.params.arguments;
    if(message.params.requestState!==undefined||message.params.inputResponses!==undefined
      ||Object.keys(args).sort().join(",")!=="delegationId,modelKey,operation"
      ||typeof args.delegationId!=="string"||!DELEGATION_ID.test(args.delegationId)
      ||typeof args.modelKey!=="string"||!DELEGATION_MODEL.test(args.modelKey)
      ||!delegatedExecutionOp(args.operation))
      return rpcError(message.id,-32602,"Exact approved Delegation selector, model and operation are required");
    const token=await coreExecution(authorized,request,config,env,args.delegationId);
    if(token.error)return json({error:token.error},503);
    const space=authorized.context.spaceId;
    const path="/api/v1/spaces/"+encodeURIComponent(space)+"/_discovery/operations?"
      +new URLSearchParams({modelKey:args.modelKey,operation:args.operation}).toString();
    const outcome=await coreJson(env,token.token,path,"GET",undefined,args.delegationId);
    if(outcome.error)return rpcResult(message.id,coreToolResult(outcome,true),modern);
    try{
      const data=outcome.payload?.data;
      if(!data||!Array.isArray(data.operations)||data.operations.length===0)
        return rpcResult(message.id,coreToolResult({error:"CORE_NOT_FOUND"},true),modern);
      if(data.operations.length!==1||data.operations[0].modelKey!==args.modelKey||data.operations[0].operation!==args.operation)
        throw Error("Mismatched operation");
      const projected=projectCoreOperationCatalog(data,space);
      const tool=projected.tools[0],binding=projected.bindings[tool.name];
      if(!binding.requiredScopes.every(scope=>authorized.context.scopes.includes(scope)))
        return rpcResult(message.id,coreToolResult({error:"CORE_PERMISSION_DENIED"},true),modern);
      // Translate only the transport envelope; the Core-owned field schemas
      // and their closed $defs references are preserved without inference.
      const schema=structuredClone(tool.inputSchema);
      delete schema.properties.spaceId;
      schema.properties={delegationId:{type:"string",pattern:"^dlg_[A-Za-z0-9_-]+$"},
        modelKey:{const:args.modelKey},operation:{const:args.operation},...schema.properties};
      schema.required=["delegationId","modelKey","operation",...schema.required.filter(key=>key!=="spaceId")];
      return rpcResult(message.id,coreToolResult({payload:{data:{
        modelKey:args.modelKey,operation:args.operation,requiredScopes:binding.requiredScopes,inputSchema:schema,
      }}}),modern);
    }catch{return rpcResult(message.id,coreToolResult({error:"CORE_OPERATION_CATALOG_INVALID"},true),modern);}
  }
  if (message.params.name.startsWith("lifespace.") && [
      "lifespace.request_user_delegation", "lifespace.user_delegation_status",
      "lifespace.execute_user_delegation"].includes(message.params.name)) {
    if (!authorized.context.mayRequestDelegation)
      return rpcError(message.id, -32602, "User Delegation is disabled for this OAuth grant");
    if(message.params.name!=="lifespace.request_user_delegation"
      && (message.params.requestState!==undefined || message.params.inputResponses!==undefined))
      return rpcError(message.id,-32602,"Elicitation state is not accepted by this Tool");
    const args=message.params.arguments;
    const space=authorized.context.spaceId;
    const composite=message.params.name==="lifespace.request_user_delegation" && Array.isArray(args.operations);
    let path,method="GET",payload,delegation=null,targetDelegation=null;
    if (message.params.name==="lifespace.request_user_delegation") {
      const requested=composite?args.operations:[{modelKey:args.modelKey,operation:args.operation}];
      if (Object.keys(args).some(k=>!["modelKey","operation","operations","reason"].includes(k))
        || typeof args.reason!=="string" || args.reason.trim().length<4 || args.reason.trim().length>250
        || (composite?(args.modelKey!==undefined || args.operation!==undefined
          || requested.length<2 || requested.length>64)
          : args.operations!==undefined)
        || requested.some(op=>!op || typeof op!=="object" || Array.isArray(op)
          || !DELEGATION_MODEL.test(op.modelKey||"") || !delegatedOp(op.operation)
          || (composite && Object.keys(op).sort().join(",")!=="modelKey,operation"))
        || new Set(requested.map(op=>op.modelKey+":"+op.operation)).size!==requested.length || new Set(requested.map(op=>op.modelKey)).size>8)
        return rpcError(message.id,-32602,"Invalid User Delegation request");
      if (requested.some(op=>!READ_DELEGATED_OPS.includes(op.operation))
        && !authorized.context.scopes.includes("resources:write"))
        return writeScopeStepUp(message.id,config,request,modern);
      const state=message.params.requestState;
      const responses=message.params.inputResponses;
      if(state!==undefined || responses!==undefined) {
        if(!urlElicitationCapable(message.params,modern) || state===undefined
          || (responses!==undefined && (!responses||typeof responses!=="object"
            ||Array.isArray(responses)
            ||Object.keys(responses).some(k=>k!==ELICITATION_KEY))))
          return rpcError(message.id,-32602,"Invalid MCP URL elicitation continuation");
        const pending=await verifyApprovalState(env,authorized,config,args,state).catch(()=>null);
        if(!pending)return rpcError(message.id,-32602,"Expired, tampered or mismatched elicitation state");
        const answered=responses?.[ELICITATION_KEY];
        if(answered!==undefined
          &&(!answered||typeof answered!=="object"
            ||Array.isArray(answered)
            ||Object.keys(answered).some(k=>k!=="action")
            ||!["accept","decline","cancel"].includes(answered.action)))
          return rpcError(message.id,-32602,"Invalid elicitation response");
        if(answered?.action==="decline"||answered?.action==="cancel")
          return rpcResult(message.id,{isError:true,content:[{type:"text",
            text:"User did not continue LifeSpace Account approval; no Delegation was executed."}]},modern);
        const statusPath="/api/v1/spaces/"+encodeURIComponent(space)
          +"/oauth-delegation-requests/"+encodeURIComponent(pending.id);
        const status=await coreJson(env,execution.token,statusPath);
        if(status.error)return rpcResult(message.id,{isError:true,
          content:[{type:"text",text:status.error}]},modern);
        const result=status.payload?.data;
        if(!delegationStatusMatches(result,pending.id,args,authorized,config))
          return rpcError(message.id,-32602,"Delegation status context mismatch");
        if(result.status==="approved") {
          if(Array.isArray(args.operations)
            ? result.operations.some(op=>!DELEGATION_ID.test(op.delegationId||""))
            : !DELEGATION_ID.test(result.delegationId||""))
            return rpcError(message.id,-32602,"Approved Delegation ID unavailable");
          return rpcResult(message.id,{content:[{type:"text",text:JSON.stringify(result)}]},modern);
        }
        if(result.status==="pending")
          return approvalInputRequired(message.id,state,{...pending,
            ...(composite?{operations:args.operations}:{modelKey:args.modelKey,operation:args.operation})},modern);
        return rpcResult(message.id,{isError:true,
          content:[{type:"text",text:"LifeSpace Account Delegation "+result.status
            +"; no operation was executed."}]},modern);
      }
      path="/api/v1/spaces/"+encodeURIComponent(space)+"/oauth-delegation-requests";
      method="POST";payload=args;
    } else if (message.params.name==="lifespace.user_delegation_status") {
      if (Object.keys(args).length!==1 || !REQUEST_ID.test(args.requestId||""))
        return rpcError(message.id,-32602,"Invalid Authorization Request ID");
      path="/api/v1/spaces/"+encodeURIComponent(space)+"/oauth-delegation-requests/"+encodeURIComponent(args.requestId);
    } else {
      const next=delegatedCoreOperation(space,args);
      if (!next) {
        // Diagnose only caller-supplied structural paths. Never inspect or
        // distinguish hidden Core records/Delegations using these messages.
        const issue=delegationExecutionArgumentProblem(args)
          ??{code:"INVALID_DELEGATION_ARGUMENT",fieldPath:null,
            repair:"Check the selected operation input schema and current model contract."};
        const path=issue.fieldPath?" at "+issue.fieldPath:"";
        return rpcError(message.id,-32602,issue.code+path+": "+issue.repair,200,issue);
      }
      if (!READ_DELEGATED_OPS.includes(args.operation)
        && !authorized.context.scopes.includes("resources:write"))
        return writeScopeStepUp(message.id,config,request,modern);
      path=next.path;method=next.method;payload=next.body;delegation=args.delegationId;targetDelegation=args.targetDelegationId??null;
    }
    const coreToken=delegation
      ? await coreExecution(authorized,request,config,env,delegation)
      : execution;
    if (coreToken.error) return json({error:coreToken.error},503);
    const outcome=await coreJson(env,coreToken.token,path,method,payload,delegation,null,targetDelegation);
    if(message.params.name==="lifespace.request_user_delegation" && !outcome.error
      && urlElicitationCapable(message.params,modern)) {
      const pending=outcome.payload?.data;
      let state;
      try {state=await signApprovalState(env,authorized,config,args,pending);}
      catch {return rpcError(message.id,-32603,"Unable to protect elicitation continuation");}
      if(!state)return rpcError(message.id,-32603,"Invalid Core approval URL or pending request");
      return approvalInputRequired(message.id,state,{
        url:pending.approvalUrl,...(composite?{operations:args.operations}:{modelKey:args.modelKey,operation:args.operation}),
      },modern);
    }
    return rpcResult(message.id,coreToolResult(outcome,true),modern);
  }
  const filter=toolSelector(message.params.name);
  if(!filter)return rpcError(message.id,-32602,"Tool is not in the currently authorized projection");
  const current=await currentToolProjection(env,execution.token,authorized.context.spaceId,filter);
  if(current.error)return json({error:current.error},503);
  // A previous compatible Core may ignore query filters. Always select the
  // exact binding, never trust a returned operation solely by position.
  const binding = Object.hasOwn(current.projected.bindings,message.params.name)
    ?current.projected.bindings[message.params.name]:undefined;
  if (!binding) return rpcError(message.id, -32602, "Tool is not in the currently authorized projection");
  // Tool discovery can show an Agent operation requiring explicit additional
  // OAuth Scope, but the current token never gains it by being listed.
  if (binding.requiredScopes.some(scope=>!authorized.context.scopes.includes(scope)))
    return writeScopeStepUp(message.id,config,request,modern);
  let operation;
  try { operation=buildCoreOperation(binding,message.params.arguments); }
  catch { return rpcError(message.id,-32602,"Invalid arguments for current Core operation"); }
  if (!operation.path.startsWith("/api/v1/spaces/"
    + encodeURIComponent(authorized.context.spaceId) + "/")) {
    return rpcError(message.id, -32602, "Selected Space mismatch");
  }
  const result = await coreJson(env, execution.token, operation.path, operation.method, operation.body);
  return rpcResult(message.id,coreToolResult(result),modern);
}

export default { fetch: handleIdentityOAuthMcp };
