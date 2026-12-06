import { test } from "node:test";
import assert from "node:assert/strict";
import {
  handleIdentityOAuthMcp, oauthResourceConfig, validateIntrospection,
} from "../src/identity-oauth-worker.mjs";

const SERVER_ID = "mcp_" + "a".repeat(32);
const RESOURCE = "https://resource.example.com/mcp/" + SERVER_ID;
const ISSUER = "https://identity.example.com";
const TOKEN = "lsp_oat_" + "A".repeat(43);
const SECRET = "synthetic-resource-secret-" + "S".repeat(40);
const base = {
  MCP_RESOURCE_URI: RESOURCE, MCP_OAUTH_ISSUER: ISSUER,
  OAUTH_RESOURCE_SERVER_SECRET: SECRET,
};
const active = {
  active: true, client_id: "ocli_synthetic",
  authorization_id: "oaz_synthetic", sub: "usr_synthetic",
  application_id: "app_synthetic", space_id: "spc_synthetic",
  agent_id: "agt_synthetic", scope: "resources:read",
  resource: RESOURCE, exp: Math.floor(Date.now() / 1000) + 180,
  allow_user_authorization: false,
};
function fixture(introspection = active) {
  const calls = [];
  const env = { ...base, IDENTITY: { fetch: async (url, init) => {
    calls.push({ url, init });
    return Response.json(introspection);
  } } };
  return { env, calls };
}
function rpc(method, opts = {}) {
  return new Request(RESOURCE, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: "Bearer " + TOKEN,
      ...opts.headers,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: opts.params || {} }),
  });
}

function modernRpc(method, opts = {}) {
  const meta = {
    "io.modelcontextprotocol/protocolVersion": "2026-07-28",
    "io.modelcontextprotocol/clientCapabilities": {},
    "io.modelcontextprotocol/clientInfo": { name: "synthetic-modern-client", version: "1.0" },
    ...(opts.meta || {}),
  };
  const params = { ...(opts.params || {}), _meta: meta };
  return new Request(RESOURCE, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: "Bearer " + TOKEN,
      "MCP-Protocol-Version": "2026-07-28",
      "Mcp-Method": method,
      ...(["tools/call","resources/read"].includes(method)
        ? { "Mcp-Name": method==="tools/call"?params.name:params.uri } : {}),
      ...(opts.headers || {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 42, method, params }),
  });
}

test("RFC 9728 metadata lists Identity as the AS, not Cloudflare Managed OAuth", async () => {
  const f = fixture();
  for (const path of ["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp/" + SERVER_ID]) {
    const result = await handleIdentityOAuthMcp(new Request("https://resource.example.com" + path), f.env);
    assert.equal(result.status, 200);
    assert.deepEqual(await result.json(), {
      resource: RESOURCE, authorization_servers: [ISSUER],
      scopes_supported: ["resources:read"], bearer_methods_supported: ["header"],
    });
  }
  assert.equal(f.calls.length, 0);
  assert.deepEqual(oauthResourceConfig(base), {
    issuer: ISSUER, resource: RESOURCE, origin: "https://resource.example.com",
    path: "/mcp/" + SERVER_ID,
    metadata: "https://resource.example.com/.well-known/oauth-protected-resource/mcp/" + SERVER_ID,
  });
});

test("one private Adapter serves multiple Core mcp_* Resources with exact OAuth isolation", async () => {
  const secondId = "mcp_" + "b".repeat(32);
  const second = "https://resource.example.com/mcp/" + secondId;
  const dynamic = {
    ...base, MCP_RESOURCE_URI: undefined,
    MCP_RESOURCE_ORIGIN: "https://resource.example.com",
  };
  const f = fixture();
  f.env = { ...f.env, ...dynamic };
  // Both IDs are syntactically canonical. The public Core ingress and its
  // current-state DB policy decide which ones are actually enabled.
  for (const [id, resource] of [[SERVER_ID, RESOURCE], [secondId, second]]) {
    const path = "/.well-known/oauth-protected-resource/mcp/" + id;
    const metadata = await handleIdentityOAuthMcp(
      new Request("https://resource.example.com" + path), f.env,
    );
    assert.equal(metadata.status, 200);
    assert.equal((await metadata.json()).resource, resource);
    const noBearer = await handleIdentityOAuthMcp(new Request(resource, {
      method: "POST", headers: {
        "content-type": "application/json", accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", method: "initialize", id: 1 }),
    }), f.env);
    assert.equal(noBearer.status, 401);
    assert.equal(noBearer.headers.get("www-authenticate")?.includes(path), true);
  }
  assert.equal(f.calls.length, 0);
  // A bearer authorized for Server A fails for Server B, including if
  // another private Service Binding caller skips the Core ingress.
  const wrongBearer = await handleIdentityOAuthMcp(new Request(second, {
    method: "POST", headers: {
      "content-type": "application/json", accept: "application/json, text/event-stream",
      authorization: "Bearer " + TOKEN,
    },
    body: JSON.stringify({ jsonrpc: "2.0", method: "initialize", id: 1 }),
  }), f.env);
  assert.equal(wrongBearer.status, 401);
  assert.equal(f.calls.length, 1);
  assert.equal(new URLSearchParams(f.calls[0].init.body).get("resource"), second);

  for (const bad of [
    "https://resource.example.com/mcp",
    "https://resource.example.com/mcp/" + secondId + "/",
    "https://resource.example.com/mcp/not-an-id",
    "https://evil.example.com/mcp/" + secondId,
  ]) {
    const response = await handleIdentityOAuthMcp(new Request(bad, { method: "GET" }), f.env);
    assert.ok(response.status === 404 || response.status === 503);
  }
  assert.equal(oauthResourceConfig({ ...dynamic, MCP_RESOURCE_URI: RESOURCE }, second), null);
  assert.equal(oauthResourceConfig({ ...dynamic, MCP_RESOURCE_ORIGIN: "https://*.example.com" }, second), null);
});

test("MCP 401 advertises protected-resource metadata before making any Identity/Core call", async () => {
  const f = fixture();
  for (const authorization of [undefined, "", "Bearer forged",
    "Bearer lsp_ort_" + "x".repeat(50), "Bearer " + "x".repeat(5000)]) {
    const req = rpc("initialize", { headers: { authorization: authorization || "" } });
    const result = await handleIdentityOAuthMcp(req, f.env);
    assert.equal(result.status, 401);
    assert.match(result.headers.get("www-authenticate") || "", /resource_metadata="https:\/\/resource\.example\.com\/\.well-known\/oauth-protected-resource\/mcp\/mcp_[a-f0-9]{32}"/u);
    assert.match(result.headers.get("www-authenticate") || "", /scope="resources:read"/u);
  }
  assert.equal(f.calls.length, 0);
});

test("Core MCP Server scope ceiling drives metadata and OAuth challenge across environments", async () => {
  for (const [environment, hint, expected] of [
    ["staging", null, "resources:read"],
    ["production", "resources:read", "resources:read"],
    ["staging", "resources:read resources:write", "resources:read resources:write"],
    ["production", "resources:read resources:write", "resources:read resources:write"],
    ["production", "resources:manage", "resources:read"],
  ]) {
    const f = fixture();
    f.env.ENVIRONMENT = environment;
    const scopeHeader = hint ? { "x-lifespace-mcp-scope-ceiling": hint } : {};
    const metadata = await handleIdentityOAuthMcp(
      new Request("https://resource.example.com/.well-known/oauth-protected-resource", {
        headers: scopeHeader,
      }), f.env,
    );
    assert.equal(metadata.status, 200);
    assert.deepEqual((await metadata.json()).scopes_supported, expected.split(" "));

    const result = await handleIdentityOAuthMcp(rpc("initialize", {
      headers: { authorization: "", ...scopeHeader },
    }), f.env);
    assert.equal(result.status, 401);
    assert.match(result.headers.get("www-authenticate") || "",
      new RegExp('scope="' + expected + '"', "u"));
    assert.equal(f.calls.length, 0);
  }
});

test("opaque token is introspected privately for its exact resource; never forwarded to Core", async () => {
  const f = fixture();
  const result = await handleIdentityOAuthMcp(rpc("initialize"), f.env);
  assert.equal(result.status, 200);
  const content = await result.json();
  assert.equal(content.result.protocolVersion, "2025-11-25");
  assert.equal(f.calls.length, 1);
  assert.equal(new URL(f.calls[0].url).pathname, "/oauth/introspect");
  assert.equal(f.calls[0].init.headers["x-lifespace-resource-secret"], SECRET);
  assert.deepEqual(Object.fromEntries(new URLSearchParams(f.calls[0].init.body)), {
    token: TOKEN, resource: RESOURCE,
  });
  assert.ok(!JSON.stringify(content).includes(TOKEN));
  assert.ok(!JSON.stringify(content).includes("usr_synthetic"));
  assert.ok(!JSON.stringify(content).includes("agt_synthetic"));
});

test("revoked, expired, wrong-resource, mismatched agent or client is rejected before protocol dispatch", async () => {
  for (const payload of [
    { ...active, active: false },
    { ...active, resource: "https://other.example.com/mcp" },
    { ...active, resource: "https://resource.example.com/mcp/mcp_" + "b".repeat(32) },
    { ...active, exp: Math.floor(Date.now() / 1000) - 2 },
    { ...active, agent_id: "" },
    { ...active, client_id: "" },
    { ...active, space_id: "" },
    { ...active, allow_user_authorization: "yes" },
    { ...active, scope: "resources:read resources:read" },
  ]) {
    const f = fixture(payload);
    const r = await handleIdentityOAuthMcp(rpc("initialize"), f.env);
    assert.equal(r.status, 401);
    assert.equal(f.calls.length, 1);
  }
});

test("Identity-verified CIMD client IDs retain exact OAuth resource and authorization context", async () => {
  const clientId = "https://agent.example.com/oauth/client.json";
  const result = validateIntrospection({ ...active, client_id: clientId }, oauthResourceConfig(base));
  assert.equal(result.context.clientId, clientId);
  assert.equal(result.context.authorizationId, active.authorization_id);
  for (const badId of [
    "http://agent.example.com/oauth/client.json",
    "https://agent.example.com/",
    "https://localhost/oauth/client.json",
    "https://127.0.0.1/oauth/client.json",
    "https://agent.example.com/oauth/client.json?redirect=https://evil.example",
    "https://bad:pass@agent.example.com/oauth/client.json",
    "https://agent.example.com:443/oauth/client.json",
  ]) {
    // URL normalization is exact; no user-supplied URL is ever fetched here.
    assert.deepEqual(
      validateIntrospection({ ...active, client_id: badId }, oauthResourceConfig(base)),
      { error: "invalid_token" },
      badId,
    );
  }
});

test("a valid write-only token cannot list read tools or silently gain read scope", async () => {
  const f = fixture({ ...active, scope: "resources:write" });
  const r = await handleIdentityOAuthMcp(rpc("tools/list"), f.env);
  assert.equal(r.status, 403);
  assert.match(r.headers.get("www-authenticate") || "", /insufficient_scope/u);
});

test("correct authorization does not yet grant Core execution or User Delegation", async () => {
  const f = fixture({ ...active, allow_user_authorization: true });
  for (const name of ["tools/list", "tools/call"]) {
    const r = await handleIdentityOAuthMcp(rpc(name), f.env);
    assert.equal(r.status, 503);
    assert.deepEqual(await r.json(), { error: "CORE_EXECUTION_NOT_CONFIGURED" });
  }
  assert.equal(f.calls.length, 2);
  assert.deepEqual(validateIntrospection({ ...active, allow_user_authorization: true }, oauthResourceConfig(base)).context, {
    clientId: active.client_id, authorizationId: active.authorization_id,
    userId: active.sub, applicationId: active.application_id,
    spaceId: active.space_id, agentId: active.agent_id,
    scopes: ["resources:read"], mayRequestDelegation: true,
  });
});

test("malformed config or missing internal resource secret fails closed without token disclosure", async () => {
  for (const env of [
    { ...base, MCP_OAUTH_ISSUER: "http://identity.example.com" },
    { ...base, MCP_RESOURCE_URI: RESOURCE + "?scope=all" },
    { ...base, MCP_RESOURCE_URI: "https://resource.example.com/mcp" },
    { ...base, MCP_RESOURCE_URI: "https://resource.example.com/mcp/" + SERVER_ID + "/other" },
    { ...base, MCP_RESOURCE_URI: "https://resource.example.com/other" },
    { ...base, MCP_OAUTH_ISSUER: "https://identity.example.com/custom" },
    { ...base, MCP_RESOURCE_URI: "https://*.example.com/mcp/" + SERVER_ID },
  ]) {
    const r = await handleIdentityOAuthMcp(rpc("initialize"), env);
    assert.equal(r.status, 503);
  }
  const r = await handleIdentityOAuthMcp(rpc("initialize"), {
    ...base, IDENTITY: fixture().env.IDENTITY,
    OAUTH_RESOURCE_SERVER_SECRET: "",
  });
  assert.equal(r.status, 503);
});

test("a different configured mcp_* Server ID on the same host cannot reuse OAuth bearer", async () => {
  const wrongServer = "mcp_" + "b".repeat(32);
  const f = fixture();
  const wrongPath = "https://resource.example.com/mcp/" + wrongServer;
  const r = await handleIdentityOAuthMcp(new Request(wrongPath, {
    method: "POST", headers: {
      authorization: "Bearer " + TOKEN,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({ jsonrpc: "2.0", method: "initialize", id: 1 }),
  }), f.env);
  assert.equal(r.status, 404);
  assert.equal(f.calls.length, 0);
});

test("host-origin mismatch, CORS origin, query/path confusion and wrong transport are denied", async () => {
  const f = fixture();
  assert.equal((await handleIdentityOAuthMcp(new Request("https://evil.example.com/mcp", { method: "POST" }), f.env)).status, 403);
  assert.equal((await handleIdentityOAuthMcp(rpc("ping", { headers: { origin: "https://evil.example.com" } }), f.env)).status, 403);
  assert.equal((await handleIdentityOAuthMcp(new Request(RESOURCE + "?foo=bar", { method: "POST" }), f.env)).status, 404);
  assert.equal((await handleIdentityOAuthMcp(new Request(RESOURCE), f.env)).status, 405);
  assert.equal(f.calls.length, 0);
});


function connectedFixture({ denied = false, wrongSpace = false, invalidExchange = false, modelCount = 1, queryStatus = 200, discoveryStatus = 200, queryThrows = false, oauthScopes = "resources:read", advertisedAccess = ["read"], mutations = false, mutationStatus = 201, coreFieldError = null, environment = "test", mcpOperations = null, mayDelegate = false, approvalStatus = "approved", introspectionOverrides = {}, modelDetailStatus = 200, ignoreCatalogFilter = false, legacyIdentity = false, combinedContextOverrides = {}, combinedStatus = null, fileReadDescriptor = null, fileUploadDescriptor = null, fileUploadCompleted = null, eligibilityResponse = null, configurationResponse = null, zeroDirectCatalog = false, trustedAgent = false, trustedSelector = "dlg_synthetic" } = {}) {
  const calls = [];
  let tokenActive = true;
  let currentApprovalStatus=approvalStatus;
  let lastApprovalReason="Synthetic one-time approval";
  let lastApprovalOps=null;
  const signToken = ["eyJ" + "syntheticheader", "syntheticpayload", "syntheticsignature"].join(".");
  const schema = "a".repeat(64);
  const modelKeys = modelCount === 1 ? ["task"]
    : Array.from({ length: modelCount }, (_unused, index) => "task_" + String(index).padStart(2, "0"));
  const inventory = { data: {
    semanticDetailPathTemplate: "/api/v1/spaces/{spaceId}/_discovery/models/{modelKey}",
    models: modelKeys.map(key => ({ key, version: 3, schemaHash: schema })),
    spaces: [{
      spaceId: wrongSpace ? "spc_other" : "spc_synthetic",
      spaceName: "Synthetic", models: modelKeys.map(key => ({ modelKey: key, access: advertisedAccess })),
    }],
  } };
  const detail = { data: {
    key: "task", version: 3, schemaHash: schema, display: { singular: "Task", plural: "Tasks" },
    query: { canonical: {
      invocation: { method: "POST", pathTemplate: "/api/v1/spaces/{spaceId}/models/{modelKey}/records/query" },
      composition: {
        selectionFacets: ["search", "filter"], selectionCombine: "intersection",
        ordering: "sort", pagination: "cursor-pagination",
      },
      search: { fields: ["title"], minLength: 1, maxLength: 100 },
      filter: {
        maxDepth: 3, maxNodes: 8,
        targets: [{ field: "status", kind: "field", valueType: "enum", operators: ["eq"], nullable: false }],
      },
      sort: {
        fields: ["createdAt"], directions: ["asc", "desc"], maxCriteria: 1,
        default: [{ field: "createdAt", direction: "desc" }],
        nullPlacement: "last", stableTieBreaker: "record-id-asc",
      },
      pagination: { limit: { minimum: 1, maximum: 50, default: 20 }, cursor: { opaque: true } },
    } },
  } };
  if (Array.isArray(mcpOperations)) detail.data.mcpOperations = mcpOperations;
  if (mutations) detail.data.mutations = {
    contractId: "mct_" + "b".repeat(64), modelVersion: 3, schemaHash: schema,
    operations: { create: { $ref: "#/$defs/Create" }, update: { $ref: "#/$defs/Update" }, delete: { type: "object", properties: { version: { type: "integer" } }, required: ["version"] } },
    $defs: { Create: { type: "object", properties: { name: { type: "string" } }, required: ["name"], additionalProperties: false },
      Update: { type: "object", properties: { name: { type: "string" }, version: { type: "integer" } }, required: ["version"], additionalProperties: false } },
  };
  // Core owns the same operation projection for every storage kind.
  // The test transport knows only opaque operationRef; no Native/External/Person dispatch.
  const operations = Array.isArray(mcpOperations) ? mcpOperations
    : mutations ? ["query", "create", "update", "delete"] : ["query"];
  const allowedOperations = operations.filter(op => ["query","get","file_read"].includes(op)
    ? advertisedAccess.includes("read") : advertisedAccess.includes("write"));
  const syntheticCatalog = modelKeys.flatMap((key,index) => allowedOperations.map((op,j) => {
    const ref = "op_" + (index * 8 + j + 1).toString(16).padStart(64,"0");
    return {operationRef:ref,modelKey:key,display:"Task",operation:op,
      title:op+" Task",description:"Core current authorized operation",
      requiredScopes:["query","get","file_read"].includes(op)?["resources:read"]:["resources:read","resources:write"],
      inputSchema:{type:"object",additionalProperties:false,
        properties:{spaceId:{type:"string",enum:[wrongSpace?"spc_other":"spc_synthetic"]},
          ...(op==="get"||op==="update"||op==="delete"||op==="file_read"
            ?{recordId:{type:"string",minLength:1}}:{}),
          ...(op==="get"?{}:{data:mutations&&["create","update"].includes(op)
            ?{$ref:op==="create"?"#/$defs/Create":"#/$defs/Update"}:{type:"object"}})},
        required:["spaceId",...(op==="get"||op==="update"||op==="delete"||op==="file_read"?["recordId"]:[]),
          ...(op==="create"||op==="update"||op==="delete"||op==="file_read"||op==="file_upload"?["data"]:[])],
        ...(mutations&&["create","update"].includes(op)?{$defs:detail.data.mutations.$defs}:{})}};
  }));
  const operationByRef = new Map(syntheticCatalog.map(row => [row.operationRef,row.operation]));
  const env = {
    ...base, ENVIRONMENT: environment,
    IDENTITY: { fetch: async (url, init) => {
      const path = new URL(url).pathname;
      calls.push({ service: "IDENTITY", path, init });
      if (path === "/oauth/introspect") return Response.json(tokenActive ? { ...active, ...introspectionOverrides,
        scope: oauthScopes, allow_user_authorization: mayDelegate } : { active: false });
      if (path === "/oauth/execution-tokens") {
        assert.equal(init.headers["x-lifespace-resource-secret"], SECRET);
        const input=JSON.parse(init.body);
        assert.deepEqual(input,{token:TOKEN,resource:RESOURCE,...(input.delegationId?{delegationId:"dlg_synthetic"}:{}),
          ...(input.includeContext?{includeContext:true}:{})});
        if(input.includeContext&&legacyIdentity)return Response.json({error:"invalid_request"},{status:400});
        if(!tokenActive)return Response.json({error:"invalid_token"},{status:401});
        if(input.includeContext&&combinedStatus)return Response.json({error:combinedStatus.error},{status:combinedStatus.status});
        const scope=input.includeContext||mutations||mcpOperations?.includes("file_upload")?oauthScopes:"resources:read";
        if(input.includeContext&&!oauthScopes.split(" ").includes("resources:read"))
          return Response.json({error:"insufficient_scope"},{status:403});
        const context={...active,...introspectionOverrides,scope,allow_user_authorization:mayDelegate,...combinedContextOverrides};
        return Response.json({data:{
          tokenType:"Bearer",accessToken:signToken,scope,expiresIn:60,
          applicationId:invalidExchange?"app_other":active.application_id,
          agentId:active.agent_id,spaceId:active.space_id,allowUserAuthorization:mayDelegate,
          ...(input.includeContext?{context}:{}),
        }});
      }
      throw new Error("Unexpected Identity endpoint " + path);
    } },
    CORE: { fetch: async (url, init) => {
      const path = new URL(url).pathname;
      calls.push({ service: "CORE", path, url:String(url), init });
      assert.equal(init.headers.authorization, trustedAgent?"Bearer lsp_agt_synthetic":"Bearer " + signToken);
      assert.ok(!JSON.stringify(init.headers).includes(TOKEN));
      if(trustedAgent){
        assert.equal(init.headers["x-lifespace-mcp-resource"],RESOURCE);
        assert.equal(init.headers["x-lifespace-delegation-id"],trustedSelector??undefined);
        if(!tokenActive)return Response.json({error:"forbidden"},{status:403});
      }
      if (denied && path.endsWith("/records/query")) return Response.json({ error: "forbidden" }, { status: 403 });
      if (mayDelegate && path === "/api/v1/spaces/spc_synthetic/oauth-delegation-requests" && init.method === "POST") {
        const v = JSON.parse(init.body);
        const operations=v.operations??[{modelKey:v.modelKey,operation:v.operation}];
        assert.ok(Array.isArray(operations)&&operations.length>=1&&operations.length<=64);
        assert.ok(new Set(operations.map(op=>op.modelKey)).size<=8);
        for(const op of operations){
          assert.ok(["task","person","external_synthetic"].includes(op.modelKey));
          assert.ok(op.modelKey==="person"
            ? ["query","get","create","update","delete"].includes(op.operation)
            : op.modelKey==="external_synthetic" ? op.operation==="update"
            : ["query","get","create","action:complete","file_read","file_upload"].includes(op.operation));
        }
        assert.equal(typeof v.reason,"string");
        lastApprovalReason=v.reason.trim();
        lastApprovalOps=operations;
        return Response.json({data:{id:"arq_"+ "f".repeat(32),status:"pending",approvalUrl:"https://account.example.test/delegation?request_id=arq_"+ "f".repeat(32),
          ...(v.operations?{operations:v.operations}:{modelKey:v.modelKey,operation:v.operation})}});
      }
      if(mayDelegate && path==="/api/v1/spaces/spc_synthetic/models/batch"){
        assert.equal(init.method,"POST");assert.equal(init.headers["x-lifespace-delegation-id"],"dlg_synthetic");
        if(denied)return Response.json({error:"private denial"},{status:403});
        return Response.json({data:{items:JSON.parse(init.body).operations.map((_,index)=>({index,status:"succeeded"}))}});
      }
      if(mayDelegate&&/^\/api\/v1\/spaces\/spc_synthetic\/semantic-relations(?:\/rel_synthetic)?$/u.test(path)){
        assert.equal(init.headers["x-lifespace-delegation-id"],"dlg_synthetic");
        assert.equal(init.headers["x-lifespace-target-delegation-id"],"dlg_target");
        if(denied)return Response.json({error:"private denial"},{status:403});
        if(init.method==="DELETE")return new Response(null,{status:204});
        return Response.json({data:{id:"rel_synthetic"}});
      }
      if (mayDelegate && /^\/api\/v1\/spaces\/spc_synthetic\/models\/task\/file-uploads(?:\/upl_[a-f0-9]{32}\/complete)?$/u.test(path)) {
        assert.equal(init.headers["x-lifespace-delegation-id"],"dlg_synthetic");
        if(denied)return Response.json({error:"private denial"},{status:403});
        if(path.endsWith("/complete"))return Response.json({data:fileUploadCompleted});
        return Response.json({data:fileUploadDescriptor},{status:201});
      }
      if (mayDelegate && path === "/api/v1/spaces/spc_synthetic/models/task/records/rec_synthetic/file-downloads") {
        assert.equal(init.headers["x-lifespace-delegation-id"],"dlg_synthetic");
        return denied?Response.json({error:"private denial"},{status:403}):Response.json({data:fileReadDescriptor});
      }
      if (mayDelegate && path === "/api/v1/spaces/spc_synthetic/oauth-delegation-requests/arq_"+"f".repeat(32)) {
        return Response.json({data:{
          id:"arq_"+"f".repeat(32),status:currentApprovalStatus,
          ...(currentApprovalStatus==="approved"?{delegationId:"dlg_synthetic"}:{}),
          clientId:introspectionOverrides.client_id||active.client_id,
          applicationId:introspectionOverrides.application_id||active.application_id,
          agentId:introspectionOverrides.agent_id||active.agent_id,
          spaceId:introspectionOverrides.space_id||active.space_id,
          resource:RESOURCE,...(lastApprovalOps?.length>1?{
            operations:lastApprovalOps.map(op=>({...op,
              ...(currentApprovalStatus==="approved"?{delegationId:"dlg_synthetic"}:{})})),
          }:{modelKey:lastApprovalOps?.[0]?.modelKey??"task",
            operation:lastApprovalOps?.[0]?.operation??"create"}),
          reason:lastApprovalReason,
        }});
      }
      if (path === "/api/v1/spaces/spc_synthetic/_authority/delegation-eligibility") {
        assert.equal(init.method,"GET");
        if(discoveryStatus!==200)return Response.json({error:"synthetic Core unavailability"},{status:discoveryStatus});
        const params=new URL(url).searchParams;
        if([...params.keys()].some(key=>key!=="modelKey"&&key!=="operation"))
          return Response.json({error:"unsupported filter"},{status:400});
        // A stale Core returning executable catalog shape must fail closed.
        const value=eligibilityResponse??{operations:syntheticCatalog};
        return Response.json({data:value});
      }
      if (path === "/api/v1/spaces/spc_synthetic/_discovery/operations") {
        if (discoveryStatus !== 200)
          return Response.json({error:"synthetic Core unavailability"},{status:discoveryStatus});
        const params=new URL(url).searchParams;
        const model=params.get("modelKey"),op=params.get("operation");
        if(params.get("mode")==="delegation_request"&&eligibilityResponse!==null)return Response.json({data:eligibilityResponse});
        if(params.get("mode")==="configuration"&&configurationResponse!==null)return Response.json({data:configurationResponse});
        const represented=mayDelegate&&!trustedAgent&&init.headers["x-lifespace-delegation-id"]==="dlg_synthetic";
        if(represented&&denied)return Response.json({error:"private denial"},{status:403});
        return Response.json({data:{operations:(zeroDirectCatalog&&!represented?[]:syntheticCatalog).filter(row=>
          ignoreCatalogFilter||((!model||row.modelKey===model)&&(!op||row.operation===op)))}});
      }
      const invocation = /^\/api\/v1\/spaces\/spc_synthetic\/_operations\/(op_[a-f0-9]{64})\/invoke$/u.exec(path);
      if (invocation) {
        assert.equal(init.method,"POST");
        const requested = JSON.parse(init.body);
        assert.deepEqual(Object.keys(requested),["arguments"]);
        const op = operationByRef.get(invocation[1]);
        if (!op) return Response.json({error:"unknown operation"},{status:404});
        if (op === "query") {
          if (denied) return Response.json({error:"forbidden"},{status:403});
          if (queryThrows) throw new Error("Synthetic Core query unavailable");
          if (queryStatus !== 200)
            return Response.json({error:{code:"SYNTHETIC_PRIVATE_ERROR",message:"Do not expose upstream details"}},{status:queryStatus});
          return Response.json({data:{items:[{title:"Synthetic only"}]}});
        }
        if (op === "file_upload") {
          if(denied)return Response.json({error:"private denial"},{status:403});
          return requested.arguments?.data?.phase==="begin"
            ?Response.json({data:fileUploadDescriptor},{status:201})
            :Response.json({data:fileUploadCompleted});
        }
        if (op === "file_read") return denied?Response.json({error:"private denial"},{status:403}):Response.json({data:fileReadDescriptor});
        if (op === "get") return Response.json({data:{id:"rec_synthetic",version:1}});
        const payload=requested.arguments?.data;
        if (["update","delete"].includes(op)&&(!Number.isSafeInteger(payload?.version)||payload.version<1))
          return Response.json({error:"Missing current version"},{status:422});
        if (mutationStatus !== 201) return Response.json({error:"synthetic write failure"},{status:mutationStatus});
        if (op === "delete") return new Response(null,{status:204});
        return Response.json({data:{id:"rec_synthetic",version:1}},{status:op==="create"?201:200});
      }
      const resourceModel=/^\/api\/v1\/spaces\/spc_synthetic\/_discovery\/models\/(task(?:_[0-9]{2})?)$/u.exec(path);
      if(resourceModel){
        if(modelDetailStatus!==200)return Response.json({error:"synthetic private metadata"},{status:modelDetailStatus});
        return Response.json({data:{...detail.data,key:resourceModel[1]}});
      }
      if (path === "/api/v1/me/_discovery/inventory") {
        if (discoveryStatus !== 200) return Response.json({ error: "synthetic upstream details" }, { status: discoveryStatus });
        return Response.json(inventory);
      }
      if (path.endsWith("/_discovery/models/batch")) {
        assert.equal(init.method, "POST");
        assert.deepEqual(JSON.parse(init.body), { modelKeys });
        return Response.json({ data: {
          models: modelKeys.map(modelKey => ({
            modelKey, detail: { ...detail.data, key: modelKey },
          })),
        } });
      }
      if (mcpOperations?.includes("get") && init.method === "GET"
        && path === "/api/v1/spaces/spc_synthetic/models/task/records/rec_synthetic") {
        return Response.json({ data: { id: "rec_synthetic", version: 1 } });
      }
      if (mayDelegate && /^\/api\/v1\/spaces\/spc_synthetic\/people(?:\/per_synthetic)?$/u.test(path)) {
        assert.equal(init.headers["x-lifespace-delegation-id"],"dlg_synthetic");
        if (init.method==="POST"){
          assert.equal(path,"/api/v1/spaces/spc_synthetic/people");
          return Response.json({data:{id:"per_synthetic",displayName:"Synthetic Person",version:1}},{status:201});
        }
        if (init.method==="GET"){
          if (path.endsWith("/per_synthetic"))
            return Response.json({data:{id:"per_synthetic",displayName:"Synthetic Person",version:1}});
          return Response.json({data:{items:[{id:"per_synthetic"}],nextCursor:null}});
        }
        if (init.method==="PATCH"){
          assert.deepEqual(JSON.parse(init.body),{version:1,displayName:"Synthetic Updated"});
          return Response.json({data:{id:"per_synthetic",displayName:"Synthetic Updated",version:2}});
        }
        if (init.method==="DELETE"){
          assert.deepEqual(JSON.parse(init.body),{version:2});
          return new Response(null,{status:204});
        }
      }
      if (mayDelegate && init.method === "POST"
        && path === "/api/v1/spaces/spc_synthetic/models/task/records/rec_synthetic/actions/complete") {
        assert.equal(init.headers["x-lifespace-delegation-id"],"dlg_synthetic");
        assert.deepEqual(JSON.parse(init.body),{version:1});
        return Response.json({data:{id:"rec_synthetic",version:2,status:"completed"}});
      }
      if (mayDelegate && init.method === "PATCH"
        && path === "/api/v1/spaces/spc_synthetic/models/external_synthetic/records/rec_external_synthetic") {
        assert.equal(init.headers["x-lifespace-delegation-id"],"dlg_synthetic");
        assert.deepEqual(JSON.parse(init.body),{amount:8});
        return Response.json({data:{id:"rec_external_synthetic",amount:8}});
      }
      if (mayDelegate && init.method === "POST" && path === "/api/v1/spaces/spc_synthetic/models/task/records") {
        assert.equal(init.headers["x-lifespace-delegation-id"], "dlg_synthetic");
        return mutationStatus===201
          ?Response.json({data:{id:"rec_synthetic",version:1}})
          :Response.json({error:coreFieldError??{code:"SYNTHETIC_PRIVATE_VALIDATION",message:"do not forward"}},{status:mutationStatus});
      }
      if (mutations && /\/records(?:\/rec_synthetic)?$/u.test(path)) {
        if (init.method === "DELETE" && mutationStatus === 201) return new Response(null, { status: 204 });
        return Response.json({ data: { id: "rec_synthetic", version: 1 } }, { status: mutationStatus });
      }
      if (path.endsWith("/records/query")) {
        if (queryThrows) throw new Error("Synthetic private upstream exception");
        if (queryStatus !== 200) {
          return Response.json({ error: { code: "SYNTHETIC_PRIVATE_ERROR", message: "Do not expose upstream details" } },
            { status: queryStatus });
        }
        return Response.json({ data: { items: [{ title: "Synthetic only" }] } });
      }
      throw new Error("Unexpected Core endpoint " + path);
    } },
  };
  return { env, calls, revokeOAuth: () => { tokenActive = false; },
    setApprovalStatus:next=>{currentApprovalStatus=next;} };
}

test("2026-07-28 stateless server/discover advertises both modern and legacy protocols", async () => {
  const f = connectedFixture();
  const response = await handleIdentityOAuthMcp(modernRpc("server/discover"), f.env);
  assert.equal(response.status, 200);
  const data = (await response.json()).result;
  assert.equal(data.resultType, "complete");
  assert.deepEqual(data.supportedVersions, ["2026-07-28", "2025-11-25"]);
  assert.ok(data._meta["io.modelcontextprotocol/serverInfo"].name);
  assert.deepEqual(f.calls.map(x => x.path), ["/oauth/introspect"]);
  // The original OAuth legacy handshake is intentionally not removed.
  const legacy = await handleIdentityOAuthMcp(rpc("initialize"), f.env);
  assert.equal(legacy.status, 200);
  assert.equal((await legacy.json()).result.protocolVersion, "2025-11-25");
});

test("modern tools/list and tools/call use per-request metadata and batched Core authority", async () => {
  const f = connectedFixture();
  const listed = await handleIdentityOAuthMcp(modernRpc("tools/list"), f.env);
  assert.equal(listed.status, 200);
  const list = (await listed.json()).result;
  assert.equal(list.resultType, "complete");
  assert.equal(list.cacheScope, "private");
  assert.equal(list.tools[0].name, "lifespace.query.task");
  const called = await handleIdentityOAuthMcp(modernRpc("tools/call", {
    params: { name: "lifespace.query.task", arguments: { spaceId: "spc_synthetic" } },
  }), f.env);
  assert.equal(called.status, 200);
  const result = (await called.json()).result;
  assert.equal(result.resultType, "complete");
  assert.equal(JSON.parse(result.content[0].text).items[0].title, "Synthetic only");
  const projections=f.calls.filter(x => x.path.endsWith("/_discovery/operations"));
  assert.equal(projections.length, 2);
  assert.equal(new URL(projections[0].url).search,"?includeBatch=true");
  assert.equal(new URL(projections[1].url).search,"?modelKey=task&operation=query");
});

test("modern headers/body mismatch, unsupported revision and legacy-only methods fail closed", async () => {
  for (const [request, expectedStatus, expectedCode] of [
    [modernRpc("tools/list", { headers: { "Mcp-Method": "tools/call" } }), 400, -32020],
    [modernRpc("tools/list", { headers: { "MCP-Protocol-Version": "2025-11-25" } }), 400, -32020],
    [modernRpc("tools/list", { meta: { "io.modelcontextprotocol/protocolVersion": "1900-01-01" } }), 400, -32020],
    [modernRpc("tools/list", { headers: { "MCP-Protocol-Version": "1900-01-01" } }), 400, -32022],
    [modernRpc("tools/call", { params: { name: "lifespace.query.task", arguments: {} },
      headers: { "Mcp-Name": "lifespace.query.other" } }), 400, -32020],
    [modernRpc("initialize"), 404, -32601],
    [modernRpc("ping"), 404, -32601],
  ]) {
    const f = connectedFixture();
    const response = await handleIdentityOAuthMcp(request, f.env);
    assert.equal(response.status, expectedStatus);
    assert.equal((await response.json()).error.code, expectedCode);
    assert.equal(f.calls.some(x => x.service === "CORE"), false);
  }
});

test("OAuth Agent Direct tools/list uses only Identity-minted Core JWT and scoped current discovery", async () => {
  const f = connectedFixture();
  const result = await handleIdentityOAuthMcp(rpc("tools/list"), f.env);
  assert.equal(result.status, 200);
  const data = await result.json();
  assert.equal(data.result.tools.length, 1);
  assert.equal(data.result.tools[0].name, "lifespace.query.task");
  assert.deepEqual(data.result.tools[0].inputSchema.properties.spaceId.enum, ["spc_synthetic"]);
  assert.deepEqual(f.calls.map(x => x.service + " " + x.path), [
    "IDENTITY /oauth/execution-tokens",
    "CORE /api/v1/spaces/spc_synthetic/_discovery/operations",
  ]);
});

test("tools/list projects 20 authorized Models in one Core batch request, not 20 Worker calls", async () => {
  const f = connectedFixture({ modelCount: 20 });
  const response = await handleIdentityOAuthMcp(rpc("tools/list"), f.env);
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(data.result.tools.length, 20);
  assert.equal(new Set(data.result.tools.map(item => item.name)).size, 20);
  assert.equal(f.calls.filter(x => x.service === "CORE").length, 1);
  assert.deepEqual(f.calls.filter(x => x.service === "CORE").map(x => x.path), [
    "/api/v1/spaces/spc_synthetic/_discovery/operations",
  ]);
});

test("known tool resolves one current semantic target, including older Core compatibility",async()=>{
  for(const ignoreCatalogFilter of [false,true]){
    const f=connectedFixture({modelCount:20,ignoreCatalogFilter});
    const response=await handleIdentityOAuthMcp(rpc("tools/call",{params:{
      name:"lifespace.query.task_07",arguments:{spaceId:"spc_synthetic"},
    }}),f.env);
    assert.equal(response.status,200);
    assert.equal(JSON.parse((await response.json()).result.content[0].text).items[0].title,"Synthetic only");
    const calls=f.calls.filter(x=>x.service==="CORE");
    assert.equal(calls.length,2);
    assert.equal(new URL(calls[0].url).search,"?modelKey=task_07&operation=query");
    assert.match(calls[1].path,/_operations\/op_0*39\/invoke$/u);
    const unknown=await handleIdentityOAuthMcp(rpc("tools/call",{params:{
      name:"lifespace.query.secret",arguments:{spaceId:"spc_synthetic"},
    }}),f.env);
    assert.equal((await unknown.json()).error.code,-32602);
    assert.equal(f.calls.filter(x=>x.path.endsWith("/invoke")).length,1);
  }
});

test("MCP model Resources are dynamic Core-authorized semantic descriptors", async () => {
  for(const modern of [false,true]){
    const f=connectedFixture({modelCount:2});
    const list=await handleIdentityOAuthMcp(modern?modernRpc("resources/list"):rpc("resources/list"),f.env);
    assert.equal(list.status,200);
    const body=(await list.json()).result;
    const uri="lifespace://spaces/spc_synthetic/models/task_00";
    assert.deepEqual(body.resources.map(r=>r.uri),[
      uri,"lifespace://spaces/spc_synthetic/models/task_01",
    ]);
    assert.ok(body.resources.every(r=>r.mimeType==="application/json"));
    if(modern){
      assert.equal(body.ttlMs,0);
      assert.equal(body.cacheScope,"private");
      assert.equal(body.resultType,"complete");
    }
    const read=await handleIdentityOAuthMcp(modern
      ? modernRpc("resources/read",{params:{uri}})
      : rpc("resources/read",{params:{uri}}),f.env);
    assert.equal(read.status,200);
    const data=(await read.json()).result;
    assert.equal(data.contents[0].uri,uri);
    assert.equal(data.contents[0].mimeType,"application/json");
    const descriptor=JSON.parse(data.contents[0].text);
    assert.equal(descriptor.key,"task_00");
    assert.equal(descriptor.version,3);
    assert.ok(descriptor.query.canonical);
    if(modern)assert.deepEqual([data.ttlMs,data.cacheScope],[0,"private"]);
    assert.equal(f.calls.some(x=>x.service==="CORE"
      &&x.path==="/api/v1/spaces/spc_synthetic/_discovery/models/task_00"),true);
    assert.equal(f.calls.some(x=>x.service==="CORE"&&x.path.endsWith("/_discovery/operations")
      &&new URL(x.url).search==="?modelKey=task_00"),true);
    assert.ok(!JSON.stringify(data).includes(TOKEN));
  }
});

test("MCP Resources never broaden model, Space, OAuth, or header authority", async () => {
  const f=connectedFixture({advertisedAccess:[]});
  const listed=await handleIdentityOAuthMcp(rpc("resources/list"),f.env);
  assert.deepEqual((await listed.json()).result.resources,[]);
  const uri="lifespace://spaces/spc_synthetic/models/task";
  for(const malformed of [
    uri,"lifespace://spaces/spc_other/models/task","lifespace://spaces/spc_synthetic/models/secret",
  ]){
    const failed=await handleIdentityOAuthMcp(rpc("resources/read",{params:{uri:malformed}}),f.env);
    assert.equal((await failed.json()).error.code,-32602);
  }
  assert.equal(f.calls.some(x=>x.service==="CORE"&&x.path.includes("/_discovery/models/task")),false);
  const authorized=connectedFixture();
  const missing=await handleIdentityOAuthMcp(modernRpc("resources/read",{
    params:{uri},headers:{"Mcp-Name":"lifespace://spaces/spc_other/models/task"},
  }),authorized.env);
  assert.equal(missing.status,400);
  assert.equal((await missing.json()).error.code,-32020);
  assert.equal(authorized.calls.filter(x=>x.service==="CORE").length,0);
  const absent=connectedFixture({modelDetailStatus:404});
  const unknown=await handleIdentityOAuthMcp(rpc("resources/read",{params:{uri}}),absent.env);
  assert.equal((await unknown.json()).error.code,-32602);
  assert.ok(!JSON.stringify(await handleIdentityOAuthMcp(rpc("resources/read",{params:{uri}}),absent.env)).includes("synthetic private metadata"));
  const revoke=connectedFixture();
  const before=await handleIdentityOAuthMcp(rpc("resources/list"),revoke.env);
  assert.equal((await before.json()).result.resources.length,1);
  revoke.revokeOAuth();
  const denied=await handleIdentityOAuthMcp(rpc("resources/read",{params:{uri}}),revoke.env);
  assert.equal(denied.status,401);
  assert.equal(revoke.calls.some(x=>x.service==="CORE"&&x.path.includes("/_discovery/models/task")),false);
});

test("OAuth MCP tools/call executes Canonical Query on the selected Space with current Core authority", async () => {
  const f = connectedFixture();
  const req = rpc("tools/call", { params: { name: "lifespace.query.task", arguments: {
    spaceId: "spc_synthetic", data: {
      search: { text: "Synthetic" },
      filter: { field: "status", op: "eq", value: "open" },
      page: { limit: 3 },
    },
  } } });
  const result = await handleIdentityOAuthMcp(req, f.env);
  assert.equal(result.status, 200);
  const resultBody = await result.json();
  assert.deepEqual(JSON.parse(resultBody.result.content[0].text), { items: [{ title: "Synthetic only" }] });
  assert.deepEqual(resultBody.result.structuredContent, { items: [{ title: "Synthetic only" }] });
  const coreQuery = f.calls.find(x => /\/_operations\/op_[a-f0-9]{64}\/invoke$/u.test(x.path));
  assert.equal(coreQuery.init.method, "POST");
  assert.deepEqual(JSON.parse(coreQuery.init.body), { arguments: {
    spaceId:"spc_synthetic", data:{
      search: { text: "Synthetic" },
      filter: { field: "status", op: "eq", value: "open" },
      page: { limit: 3 },
    },
  } });
  assert.ok(!JSON.stringify(f.calls.filter(x => x.service === "CORE")).includes(TOKEN));
});

test("revoking an OAuth Authorization invalidates cached MCP tool calls without a tool refresh", async () => {
  const f = connectedFixture();
  const list = await handleIdentityOAuthMcp(rpc("tools/list"), f.env);
  assert.equal(list.status, 200);
  assert.equal((await list.json()).result.tools[0].name, "lifespace.query.task");
  const before = f.calls.length;

  // Identity invalidates the authorization after the Client caches tools/list.
  // An unexpired client tool schema must never become execution authority.
  f.revokeOAuth();
  for (const request of [
    rpc("tools/call", { params: { name: "lifespace.query.task", arguments: { spaceId: "spc_synthetic" } } }),
    modernRpc("tools/call", { params: { name: "lifespace.query.task", arguments: { spaceId: "spc_synthetic" } } }),
    rpc("tools/list"),
  ]) {
    const response = await handleIdentityOAuthMcp(request, f.env);
    assert.equal(response.status, 401);
    assert.match(response.headers.get("www-authenticate") || "", /invalid_token/u);
    assert.ok(!JSON.stringify(await response.json()).includes(TOKEN));
  }
  assert.deepEqual(f.calls.slice(before).map(call => call.path), [
    "/oauth/execution-tokens", "/oauth/execution-tokens", "/oauth/execution-tokens",
  ]);
  assert.equal(f.calls.filter(call => call.path.endsWith("/records/query")).length, 0);
});

test("legacy and stateless modern MCP Tool results include backward-compatible structuredContent", async () => {
  for(const modern of [false,true]) {
    const f=connectedFixture({mayDelegate:true,oauthScopes:"resources:read resources:write",
      mutations:true,advertisedAccess:["read","write"]});
    const req=modern
      ?modernRpc("tools/call",{params:{name:"lifespace.create.task",
        arguments:{spaceId:"spc_synthetic",data:{name:"Synthetic only"}}}})
      :rpc("tools/call",{params:{name:"lifespace.create.task",
        arguments:{spaceId:"spc_synthetic",data:{name:"Synthetic only"}}}});
    const response=await handleIdentityOAuthMcp(req,f.env);
    assert.equal(response.status,200);
    const result=(await response.json()).result;
    assert.deepEqual(result.structuredContent,{id:"rec_synthetic",version:1});
    assert.deepEqual(JSON.parse(result.content[0].text),result.structuredContent);
    if(modern)assert.equal(result.resultType,"complete");
  }
});

test("User Delegation success retains original text while exposing Core-backed structuredContent", async () => {
  const f=connectedFixture({mayDelegate:true,oauthScopes:"resources:read resources:write"});
  const response=await handleIdentityOAuthMcp(rpc("tools/call",{params:{
    name:"lifespace.request_user_delegation",arguments:{
      modelKey:"task",operation:"create",reason:"Synthetic approval",
    },
  }}),f.env);
  const result=(await response.json()).result;
  assert.equal(result.structuredContent.status,"pending");
  assert.equal(result.structuredContent.id,"arq_"+"f".repeat(32));
  assert.deepEqual(JSON.parse(result.content[0].text),result.structuredContent);
  assert.ok(!JSON.stringify(result).includes(TOKEN));
});

test("OAuth read/write consent and a write-capable Core preview cannot widen read-only MCP execution", async () => {
  // Tests the existing read-only resource server, not a new write capability.
  // Even a broader OAuth consent/Grant/Server must not forge a mutation tool.
  const f = connectedFixture({
    oauthScopes: "resources:read resources:write", advertisedAccess: ["read", "write"],
  });
  const list = await handleIdentityOAuthMcp(rpc("tools/list"), f.env);
  assert.equal(list.status, 200);
  assert.deepEqual((await list.json()).result.tools.map(tool => tool.name), ["lifespace.query.task"]);

  for (const name of [
    "lifespace.create.task", "lifespace.update.task",
    "lifespace.delete.task", "lifespace.action.task.complete",
  ]) {
    const response = await handleIdentityOAuthMcp(rpc("tools/call", {
      params: { name, arguments: { spaceId: "spc_synthetic", title: "Synthetic only" } },
    }), f.env);
    assert.equal(response.status, 200);
    assert.equal((await response.json()).error.code, -32602);
  }
  assert.equal(f.calls.some(call => call.path.endsWith("/records")), false);
  assert.equal(f.calls.some(call => call.path.endsWith("/records/query")), false);

  const read = await handleIdentityOAuthMcp(rpc("tools/call", {
    params: { name: "lifespace.query.task", arguments: { spaceId: "spc_synthetic" } },
  }), f.env);
  assert.equal(read.status, 200);
  assert.equal(JSON.parse((await read.json()).result.content[0].text).items[0].title, "Synthetic only");
  assert.equal(f.calls.filter(call => call.path.includes("/_operations/op_")).length, 1);
  assert.ok(!JSON.stringify(f.calls.filter(call => call.service === "CORE")).includes(TOKEN));
});

test("Agent cannot select a second Space, stale tool or write API through OAuth MCP adapter", async () => {
  const f = connectedFixture();
  const wrong = await handleIdentityOAuthMcp(rpc("tools/call", { params: { name: "lifespace.query.task",
    arguments: { spaceId: "spc_other" } } }), f.env);
  assert.equal((await wrong.json()).error.code, -32602);
  assert.equal(f.calls.some(x => x.path.endsWith("/records/query")), false);
  const stale = await handleIdentityOAuthMcp(rpc("tools/call", { params: { name: "lifespace.update.task",
    arguments: { spaceId: "spc_synthetic" } } }), f.env);
  assert.equal((await stale.json()).error.code, -32602);
  assert.equal(f.calls.some(x => x.path.endsWith("/records/query")), false);
});

test("Core current-state denial is returned as a denied tool operation, never retried with OAuth bearer", async () => {
  const f = connectedFixture({ denied: true });
  const response = await handleIdentityOAuthMcp(rpc("tools/call", { params: { name: "lifespace.query.task",
    arguments: { spaceId: "spc_synthetic" } } }), f.env);
  assert.equal(response.status, 200);
  const payload = await response.json();
  assert.equal(payload.result.isError, true);
  assert.equal(payload.result.content[0].text, "CORE_PERMISSION_DENIED");
  assert.ok(!JSON.stringify(f.calls.filter(x => x.service === "CORE")).includes(TOKEN));
});

test("Core Canonical Query 400/422 becomes a bounded MCP invalid-arguments tool result", async () => {
  for (const status of [400, 422]) {
    const f = connectedFixture({ queryStatus: status });
    const response = await handleIdentityOAuthMcp(modernRpc("tools/call", {
      params: { name: "lifespace.query.task", arguments: {
        spaceId: "spc_synthetic", data: { cursor: "synthetic-invalid-cursor" },
      } },
    }), f.env);
    assert.equal(response.status, 200);
    const payload = await response.json();
    assert.equal(payload.result.resultType, "complete");
    assert.equal(payload.result.isError, true);
    assert.deepEqual(payload.result.content, [{ type: "text", text: "INVALID_OPERATION_ARGUMENTS" }]);
    assert.equal(f.calls.filter(call => call.path.includes("/_operations/op_")).length, 1);
    assert.ok(!JSON.stringify(payload).includes("SYNTHETIC_PRIVATE_ERROR"));
    assert.ok(!JSON.stringify(payload).includes(TOKEN));
  }
});

test("Core permission failures, upstream outages and discovery errors remain fail-closed", async () => {
  for (const [queryStatus, expected] of [
    [401, "CORE_PERMISSION_DENIED"], [403, "CORE_PERMISSION_DENIED"],
    [404, "CORE_NOT_FOUND"], [409, "RECORD_VERSION_CONFLICT"],
    [429, "CORE_RATE_LIMITED"], [500, "CORE_UNAVAILABLE"],
  ]) {
    const f = connectedFixture({ queryStatus });
    const response = await handleIdentityOAuthMcp(rpc("tools/call", {
      params: { name: "lifespace.query.task", arguments: { spaceId: "spc_synthetic" } },
    }), f.env);
    assert.equal(response.status, 200);
    const payload = await response.json();
    assert.equal(payload.result.isError, true);
    assert.equal(payload.result.content[0].text, expected);
    assert.equal(payload.result.structuredContent, undefined);
    assert.ok(!JSON.stringify(payload).includes("SYNTHETIC_PRIVATE_ERROR"));
  }
  const interrupted = connectedFixture({ queryThrows: true });
  const failed = await handleIdentityOAuthMcp(rpc("tools/call", {
    params: { name: "lifespace.query.task", arguments: { spaceId: "spc_synthetic" } },
  }), interrupted.env);
  assert.equal((await failed.json()).result.content[0].text, "CORE_UNAVAILABLE");

  // Discovery does not accept user Canonical Query parameters; a 400 here
  // remains an upstream failure rather than an invalid tool argument.
  const discovery = connectedFixture({ discoveryStatus: 400 });
  const response = await handleIdentityOAuthMcp(rpc("tools/list"), discovery.env);
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { error: "CORE_UNAVAILABLE" });
});

test("Core returned a different Space or Identity exchange mismatched Agent context: fail closed", async () => {
  for (const f of [connectedFixture({ wrongSpace: true }), connectedFixture({ invalidExchange: true })]) {
    const response = await handleIdentityOAuthMcp(rpc("tools/list"), f.env);
    assert.equal(response.status, 503);
    assert.equal(f.calls.some(x => x.path.endsWith("/records/query")), false);
  }
});


test("Staging projects and executes only Core contract-backed Native mutations with exact Space/version", async () => {
  const f = connectedFixture({ mutations: true, environment: "staging", oauthScopes: "resources:read resources:write", advertisedAccess: ["read", "write"] });
  const tools = (await (await handleIdentityOAuthMcp(rpc("tools/list"), f.env)).json()).result.tools;
  assert.deepEqual(tools.map(t => t.name).sort(), ["lifespace.create.task", "lifespace.delete.task", "lifespace.query.task", "lifespace.update.task"]);
  assert.equal(tools.find(t => t.name === "lifespace.create.task").inputSchema.properties.data.$ref, "#/$defs/Create");
  for (const [op, args] of [
    ["create", { spaceId: "spc_synthetic", data: { name: "Synthetic only" } }],
    ["update", { spaceId: "spc_synthetic", recordId: "rec_synthetic", data: { version: 1, name: "Changed" } }],
    ["delete", { spaceId: "spc_synthetic", recordId: "rec_synthetic", data: { version: 1 } }],
  ]) {
    const response = await handleIdentityOAuthMcp(rpc("tools/call", { params: { name: "lifespace." + op + ".task", arguments: args } }), f.env);
    const result = (await response.json()).result;
    assert.equal(result.isError, undefined);
    if (op === "delete") assert.equal(JSON.parse(result.content[0].text).deleted, true);
  }
  assert.deepEqual(f.calls.filter(c => /\/_operations\/op_[a-f0-9]{64}\/invoke$/u.test(c.path)).map(c => c.init.method), ["POST", "POST", "POST"]);
  for (const args of [
    { spaceId: "spc_other", data: { name: "No" } },
    { spaceId: "spc_synthetic", data: {}, principalUserId: "usr_other" },
  ]) {
    const denied = await handleIdentityOAuthMcp(rpc("tools/call", { params: { name: "lifespace.create.task", arguments: args } }), f.env);
    assert.equal((await denied.json()).error.code, -32602);
  }
  const badVersion = await handleIdentityOAuthMcp(rpc("tools/call", { params: { name: "lifespace.delete.task", arguments: { spaceId: "spc_synthetic", recordId: "rec_synthetic", data: {} } } }), f.env);
  assert.deepEqual((await badVersion.json()).result.content, [
    {type:"text",text:"INVALID_OPERATION_ARGUMENTS"}]);
  f.revokeOAuth();
  assert.equal((await handleIdentityOAuthMcp(rpc("tools/call", { params: { name: "lifespace.create.task", arguments: { spaceId: "spc_synthetic", data: { name: "No" } } } }), f.env)).status, 401);
});

test("Get-only Server lists only Native Get and executes exact record read", async () => {
  const f = connectedFixture({ mcpOperations: ["get"] });
  const listed = await handleIdentityOAuthMcp(rpc("tools/list"), f.env);
  assert.equal(listed.status, 200);
  assert.deepEqual((await listed.json()).result.tools.map(t => t.name), ["lifespace.get.task"]);
  const fetched = await handleIdentityOAuthMcp(rpc("tools/call", {
    params: { name: "lifespace.get.task",
      arguments: { spaceId: "spc_synthetic", recordId: "rec_synthetic" } },
  }), f.env);
  assert.deepEqual(JSON.parse((await fetched.json()).result.content[0].text),
    { id: "rec_synthetic", version: 1 });
  assert.ok(f.calls.some(c => c.service === "CORE"
    && /\/_operations\/op_[a-f0-9]{64}\/invoke$/u.test(c.path)
    && JSON.parse(c.init.body).arguments.recordId === "rec_synthetic"));
  const forbidden = await handleIdentityOAuthMcp(rpc("tools/call", {
    params: { name: "lifespace.query.task", arguments: { spaceId: "spc_synthetic" } },
  }), f.env);
  assert.equal((await forbidden.json()).error.code, -32602);
});

test("trusted MCP Agent uses explicit represented Core context without OAuth exchange",async()=>{
  const f=connectedFixture({trustedAgent:true});
  const headers={authorization:"Bearer lsp_agt_synthetic","x-lifespace-space-id":"spc_synthetic","x-lifespace-delegation-id":"dlg_synthetic"};
  const call=(method,params={})=>handleIdentityOAuthMcp(rpc(method,{headers,params}),f.env);
  const init=await call("initialize");
  assert.equal(init.status,200);
  const listed=await call("tools/list");
  assert.equal(listed.status,200);
  const tools=(await listed.json()).result.tools;
  assert.ok(tools.some(x=>x.name==="lifespace.query.task"));
  assert.ok(tools.every(x=>!x.securitySchemes&&!x.name.includes("user_delegation")));
  const invoked=await call("tools/call",{name:"lifespace.query.task",arguments:{spaceId:"spc_synthetic",data:{}}});
  assert.equal(invoked.status,200);
  assert.equal((await invoked.json()).result.isError,undefined);
  const wrong=await call("tools/call",{name:"lifespace.query.task",arguments:{spaceId:"spc_other",data:{}}});
  assert.equal((await wrong.json()).error.code,-32602);
  const malformed=await handleIdentityOAuthMcp(rpc("initialize",{headers:{...headers,"x-lifespace-delegation-id":""}}),f.env);
  assert.equal(malformed.status,403);
  const approval=await call("tools/call",{name:"lifespace.request_user_delegation",arguments:{modelKey:"task",operation:"query",reason:"no trusted confirmation through MCP"}});
  assert.equal((await approval.json()).error.code,-32602);
  assert.ok(f.calls.every(x=>x.service==="CORE"));
});

test("opaque Agent initializes and discovers configuration without Delegation or Grant",async()=>{
  const configuredOperations=[{modelKey:"task",operation:"query",requiredScopes:["resources:read"]}];
  const f=connectedFixture({trustedAgent:true,trustedSelector:null,zeroDirectCatalog:true,configurationResponse:{configuredOperations}});
  const headers={authorization:"Bearer lsp_agt_synthetic","x-lifespace-space-id":"spc_synthetic"};
  const call=(fixture,method,params={})=>handleIdentityOAuthMcp(rpc(method,{headers,params}),fixture.env);
  assert.equal((await call(f,"initialize")).status,200);
  const tools=(await (await call(f,"tools/list")).json()).result.tools;
  assert.deepEqual(tools.map(t=>t.name),["lifespace.discover_capabilities"]);
  const preview=await call(f,"tools/call",{name:"lifespace.discover_capabilities",arguments:{modelKey:"task",operation:"query"}});
  assert.deepEqual((await preview.json()).result.structuredContent,{configuredOperations});
  const denied=await call(f,"tools/call",{name:"lifespace.query.task",arguments:{spaceId:"spc_synthetic",data:{}}});
  assert.equal((await denied.json()).error.code,-32602);
  assert.ok(f.calls.every(x=>x.service==="CORE"&&x.init.headers["x-lifespace-delegation-id"]===undefined));
  for(const response of [null,{configuredOperations:[{...configuredOperations[0],operationRef:"op_hidden"}]}]){
    const broken=connectedFixture({trustedAgent:true,trustedSelector:null,zeroDirectCatalog:true,configurationResponse:response});
    const result=(await (await call(broken,"tools/call",{name:"lifespace.discover_capabilities",arguments:{}})).json()).result;
    assert.equal(result.isError,true);
  }
  const direct=connectedFixture({trustedAgent:true,trustedSelector:null});
  const directList=(await (await call(direct,"tools/list")).json()).result.tools;
  assert.ok(directList.some(t=>t.name==="lifespace.query.task"));
  const invoked=await call(direct,"tools/call",{name:"lifespace.query.task",arguments:{spaceId:"spc_synthetic",data:{}}});
  assert.equal((await invoked.json()).result.isError,undefined);
});

test("delegation eligibility is separate metadata and never creates direct tool bindings",async()=>{
  const eligibleOperations=[{modelKey:"task",operation:"query",requiredScopes:["resources:read"]}];
  const f=connectedFixture({mayDelegate:true,zeroDirectCatalog:true,eligibilityResponse:{eligibleOperations}});
  const list=await handleIdentityOAuthMcp(rpc("tools/list"),f.env);
  const tools=(await list.json()).result.tools;
  assert.ok(tools.some(t=>t.name==="lifespace.discover_user_delegation"));
  assert.ok(!tools.some(t=>t.name==="lifespace.query.task"));
  const call=(fixture,args)=>handleIdentityOAuthMcp(rpc("tools/call",{params:{
    name:"lifespace.discover_user_delegation",arguments:args,
  }}),fixture.env);
  const preview=await call(f,{modelKey:"task",operation:"query"});
  assert.deepEqual(JSON.parse((await preview.json()).result.content[0].text),{eligibleOperations});
  assert.ok(f.calls.some(x=>x.path==="/api/v1/spaces/spc_synthetic/_authority/delegation-eligibility"));
  assert.equal(f.calls.some(x=>x.path.endsWith("/_discovery/operations")
    &&x.init?.method==="GET"&&x.init?.headers?.["x-lifespace-delegation-id"]!==undefined),false);
  const full=await call(f,{});
  assert.deepEqual(JSON.parse((await full.json()).result.content[0].text),{eligibleOperations});
  const bad=await call(f,{operation:"query"});
  assert.equal((await bad.json()).error.code,-32602);
  const direct=await handleIdentityOAuthMcp(rpc("tools/call",{params:{
    name:"lifespace.query.task",arguments:{spaceId:"spc_synthetic",data:{}},
  }}),f.env);
  assert.equal((await direct.json()).error.code,-32602);
  const disabled=connectedFixture({mayDelegate:false});
  assert.equal((await (await call(disabled,{})).json()).error.code,-32602);
  // A legacy or malformed response cannot be interpreted as eligibility.
  for(const response of [null,{eligibleOperations:[{...eligibleOperations[0],operationRef:"op_secret"}]},
    {eligibleOperations:[{modelKey:"task",operation:"create",requiredScopes:["resources:read","resources:write"]}]}]){
    const fixture=connectedFixture({mayDelegate:true,eligibilityResponse:response});
    const result=(await (await call(fixture,{})).json()).result;
    assert.equal(result.isError,true);
  }
});

test("approved operation schema is fetched on demand, not from direct Agent Grants",async()=>{
  const f=connectedFixture({mayDelegate:true,zeroDirectCatalog:true,mutations:true,
    advertisedAccess:["read","write"],oauthScopes:"resources:read resources:write"});
  const listed=await handleIdentityOAuthMcp(rpc("tools/list"),f.env);
  const names=(await listed.json()).result.tools.map(tool=>tool.name);
  assert.ok(names.includes("lifespace.describe_user_delegation"));
  assert.ok(!names.includes("lifespace.update.task"));
  const args={delegationId:"dlg_synthetic",modelKey:"task",operation:"update"};
  const call=(fixture,input)=>handleIdentityOAuthMcp(rpc("tools/call",{params:{
    name:"lifespace.describe_user_delegation",arguments:input,
  }}),fixture.env);
  const result=(await (await call(f,args)).json()).result;
  assert.equal(result.isError,undefined);
  const descriptor=JSON.parse(result.content[0].text);
  assert.deepEqual(descriptor.inputSchema.required,["delegationId","modelKey","operation","recordId","data"]);
  assert.equal(descriptor.inputSchema.properties.spaceId,undefined);
  assert.equal(descriptor.inputSchema.properties.data.$ref,"#/$defs/Update");
  assert.deepEqual(descriptor.inputSchema.$defs.Update.required,["version"]);
  assert.ok(f.calls.some(x=>x.path.endsWith("/_discovery/operations")&&x.url.includes("modelKey=task&operation=update")
    &&x.init.headers["x-lifespace-delegation-id"]==="dlg_synthetic"&&x.init.method==="GET"));
  assert.equal(f.calls.some(x=>x.service==="CORE"&&x.init.method!=="GET"),false);
  for(const fixture of [
    connectedFixture({mayDelegate:true,mutations:true,advertisedAccess:["read","write"],denied:true,oauthScopes:"resources:read resources:write"}),
    connectedFixture({mayDelegate:true,mutations:true,advertisedAccess:["read","write"],ignoreCatalogFilter:true,oauthScopes:"resources:read resources:write"}),
  ]){
    const failed=(await (await call(fixture,args)).json()).result;
    assert.equal(failed.isError,true);
    assert.equal(failed.structuredContent?.inputSchema,undefined);
    assert.ok(!failed.content[0].text.includes("private denial"));
  }
  const invalid=(await (await call(f,{...args,data:{}})).json()).error;
  assert.equal(invalid.code,-32602);
});

test("OAuth relation transport preserves both explicit selectors and does not turn relation deletion into record deletion",async()=>{
  const f=connectedFixture({mayDelegate:true,zeroDirectCatalog:true,oauthScopes:"resources:read resources:write"});
  const source={kind:"record",modelKey:"task",recordId:"rec_synthetic"};
  const target={kind:"record",modelKey:"evidence",recordId:"rec_target"};
  const base={delegationId:"dlg_synthetic",targetDelegationId:"dlg_target",modelKey:"task"};
  const call=(fixture,args)=>handleIdentityOAuthMcp(rpc("tools/call",{params:{name:"lifespace.execute_user_delegation",arguments:args}}),fixture.env);
  for(const [op,data,method] of [
    ["relation_create",{source,target,predicate:"relates_to"},"POST"],
    ["relation_query",{source,target,limit:5},"GET"],
    ["relation_get",{relationId:"rel_synthetic"},"GET"],
    ["relation_delete",{relationId:"rel_synthetic"},"DELETE"],
  ]){
    const result=(await (await call(f,{...base,operation:op,data})).json()).result;
    assert.notEqual(result.isError,true);
    const last=f.calls.filter(x=>x.service==="CORE"&&x.path.includes("/semantic-relations")).at(-1);
    assert.equal(last.init.method,method);
    assert.equal(last.init.headers["x-lifespace-target-delegation-id"],"dlg_target");
    if(op==="relation_query")assert.equal(new URL(last.url).searchParams.get("targetRecordId"),"rec_target");
  }
  for(const args of [
    {...base,targetDelegationId:undefined,operation:"relation_create",data:{source,target,predicate:"relates_to"}},
    {...base,targetDelegationId:"dlg_synthetic",operation:"relation_get",data:{relationId:"rel_synthetic"}},
    {...base,operation:"update",recordId:"rec_synthetic",data:{version:1}},
  ])assert.equal((await (await call(f,args)).json()).error.code,-32602);
  const denied=connectedFixture({mayDelegate:true,denied:true,zeroDirectCatalog:true,oauthScopes:"resources:read resources:write"});
  const result=(await (await call(denied,{...base,operation:"relation_create",data:{source,target,predicate:"relates_to"}})).json()).result;
  assert.equal(result.isError,true);assert.ok(!result.content[0].text.includes("private denial"));
});

test("third-party OAuth may request LifeSpace Account URL, status and explicit represented execution", async () => {
  const f=connectedFixture({mayDelegate:true, oauthScopes:"resources:read resources:write"});
  const listed=await handleIdentityOAuthMcp(rpc("tools/list"),f.env);
  assert.equal(listed.status,200);
  const tools=(await listed.json()).result.tools;
  const names=tools.map(x=>x.name);
  assert.ok(names.includes("lifespace.request_user_delegation"));
  assert.ok(names.includes("lifespace.user_delegation_status"));
  assert.ok(names.includes("lifespace.execute_user_delegation"));
  const executeTool=tools.find(x=>x.name==="lifespace.execute_user_delegation");
  assert.ok(executeTool?.description?.includes("Account selects one-use, bounded time-limited repeat, or until-revoked lifetime"));
  assert.equal(executeTool?.inputSchema?.properties?.mode,undefined,
    "Agent must not choose duration/lifetime; only Account User can decide");

  const request=await handleIdentityOAuthMcp(rpc("tools/call",{params:{
    name:"lifespace.request_user_delegation",arguments:{
      modelKey:"task",operation:"create",reason:"Please create one task",
    },
  }}),f.env);
  const result=JSON.parse((await request.json()).result.content[0].text);
  assert.match(result.approvalUrl,/^https:\/\/account\.example\.test\/delegation\?request_id=arq_/u);
  const status=await handleIdentityOAuthMcp(rpc("tools/call",{params:{
    name:"lifespace.user_delegation_status",arguments:{requestId:"arq_"+"f".repeat(32)},
  }}),f.env);
  assert.equal(JSON.parse((await status.json()).result.content[0].text).status,"approved");
  const invoked=await handleIdentityOAuthMcp(rpc("tools/call",{params:{
    name:"lifespace.execute_user_delegation",arguments:{
      delegationId:"dlg_synthetic",modelKey:"task",operation:"create",data:{name:"Synthetic only"},
    },
  }}),f.env);
  assert.deepEqual(JSON.parse((await invoked.json()).result.content[0].text),{id:"rec_synthetic",version:1});
  const executeCalls=f.calls.filter(x=>x.path==="/oauth/execution-tokens");
  assert.ok(executeCalls.some(x=>JSON.parse(x.init.body).delegationId==="dlg_synthetic"));
  assert.ok(f.calls.some(x=>x.service==="CORE" && x.init.headers["x-lifespace-delegation-id"]==="dlg_synthetic"));
  // Published Native Action is another exact operation under the same
  // Account approval UX; it is never routed through trusted Agent confirmation.
  const actionRequest=await handleIdentityOAuthMcp(rpc("tools/call",{params:{
    name:"lifespace.request_user_delegation",arguments:{
      modelKey:"task",operation:"action:complete",reason:"Complete approved task once",
    },
  }}),f.env);
  assert.ok(JSON.parse((await actionRequest.json()).result.content[0].text).approvalUrl);
  const action=await handleIdentityOAuthMcp(rpc("tools/call",{params:{
    name:"lifespace.execute_user_delegation",arguments:{
      delegationId:"dlg_synthetic",modelKey:"task",operation:"action:complete",
      recordId:"rec_synthetic",data:{version:1},
    },
  }}),f.env);
  assert.deepEqual(JSON.parse((await action.json()).result.content[0].text),
    {id:"rec_synthetic",version:2,status:"completed"});
  assert.ok(f.calls.some(x=>x.service==="CORE"&&x.path.endsWith("/records/rec_synthetic/actions/complete")));
  // Only tools/list needs discovery; Delegation operations independently
  // resolve exact current Core authority without the direct Agent catalog.
  assert.equal(f.calls.filter(x=>x.path.endsWith("/_discovery/operations")).length,1);
});

test("composite OAuth Tool requests query/get/file_read once and retrieves separate approved selectors",async()=>{
  const f=connectedFixture({mayDelegate:true,oauthScopes:"resources:read"});
  const args={operations:[
    {modelKey:"task",operation:"query"},
    {modelKey:"task",operation:"get"},
    {modelKey:"task",operation:"file_read"},
  ],reason:"Browse and download a synthetic document"};
  const list=await handleIdentityOAuthMcp(rpc("tools/list"),f.env);
  const schema=(await list.json()).result.tools.find(x=>x.name==="lifespace.request_user_delegation").inputSchema;
  assert.equal(schema.properties.operations.minItems,2);
  assert.equal(schema.properties.operations.maxItems,64);
  const result=await handleIdentityOAuthMcp(rpc("tools/call",{params:{
    name:"lifespace.request_user_delegation",arguments:args,
  }}),f.env);
  assert.equal(result.status,200);
  const data=(await result.json()).result.structuredContent;
  assert.deepEqual(data.operations,args.operations);
  assert.ok(data.approvalUrl);
  assert.equal(f.calls.filter(x=>x.path.endsWith("/oauth-delegation-requests")
    &&x.init.method==="POST").length,1);
  const status=await handleIdentityOAuthMcp(rpc("tools/call",{params:{
    name:"lifespace.user_delegation_status",arguments:{requestId:"arq_"+"f".repeat(32)},
  }}),f.env);
  const approved=(await status.json()).result.structuredContent;
  assert.equal(approved.status,"approved");
  assert.equal(approved.operations.length,3);
  assert.ok(approved.operations.every(x=>x.delegationId==="dlg_synthetic"));
  for(const rejected of [
    {operations:[args.operations[0],args.operations[0]],reason:args.reason},
    {operations:[args.operations[0]],reason:args.reason},
    {operations:args.operations,modelKey:"task",reason:args.reason},
    {operations:Array.from({length:65},(_,i)=>({modelKey:"task",operation:"action:op_"+i})),reason:args.reason},
    {operations:Array.from({length:9},(_,i)=>({modelKey:"model_"+i,operation:"get"})),reason:args.reason},
  ]){
    const invalid=await handleIdentityOAuthMcp(rpc("tools/call",{params:{
      name:"lifespace.request_user_delegation",arguments:rejected,
    }}),f.env);
    assert.equal((await invalid.json()).error.code,-32602);
  }
  assert.equal(f.calls.filter(x=>x.path.endsWith("/oauth-delegation-requests")
    &&x.init.method==="POST").length,1);
});

test("third-party Account-approved Person supports Kernel routes but never inherits Native record ids or authority", async()=>{
  const f=connectedFixture({mayDelegate:true,oauthScopes:"resources:read resources:write"});
  async function call(name,args){
    const resp=await handleIdentityOAuthMcp(rpc("tools/call",{params:{
      name,arguments:args,
    }}),f.env);
    return (await resp.json());
  }
  const request=await call("lifespace.request_user_delegation",{
    modelKey:"person",operation:"create",reason:"Create one approved Person",
  });
  assert.ok(JSON.parse(request.result.content[0].text).approvalUrl);
  const base={delegationId:"dlg_synthetic",modelKey:"person"};
  const create=await call("lifespace.execute_user_delegation",{
    ...base,operation:"create",data:{displayName:"Synthetic Person"},
  });
  assert.equal(JSON.parse(create.result.content[0].text).id,"per_synthetic");
  const get=await call("lifespace.execute_user_delegation",{
    ...base,operation:"get",recordId:"per_synthetic",
  });
  assert.equal(JSON.parse(get.result.content[0].text).displayName,"Synthetic Person");
  const query=await call("lifespace.execute_user_delegation",{
    ...base,operation:"query",data:{search:"Synthetic",limit:3},
  });
  assert.equal(JSON.parse(query.result.content[0].text).items[0].id,"per_synthetic");
  assert.ok(f.calls.some(c=>c.service==="CORE" && c.init.method==="GET"
    && c.url.includes("/people?q=Synthetic&limit=3")));
  const updated=await call("lifespace.execute_user_delegation",{
    ...base,operation:"update",recordId:"per_synthetic",
    data:{version:1,displayName:"Synthetic Updated"},
  });
  assert.equal(JSON.parse(updated.result.content[0].text).version,2);
  const deleted=await call("lifespace.execute_user_delegation",{
    ...base,operation:"delete",recordId:"per_synthetic",data:{version:2},
  });
  assert.equal(JSON.parse(deleted.result.content[0].text).deleted,true);
  const wrongId=await call("lifespace.execute_user_delegation",{
    ...base,operation:"update",recordId:"rec_native",
    data:{version:1,displayName:"Forbidden"},
  });
  assert.equal(wrongId.error.code,-32602);
  const wrongSchema=await call("lifespace.execute_user_delegation",{
    ...base,operation:"query",data:{arbitrary:"field"},
  });
  assert.equal(wrongSchema.error.code,-32602);
  assert.equal(f.calls.filter(c=>c.service==="CORE"&&c.path.includes("/people")).length,5);
});

test("External Account-approved write passes current Provider payload without Native version; Core owns at-most-one attempt",async()=>{
  const f=connectedFixture({mayDelegate:true,oauthScopes:"resources:read resources:write"});
  const request=await handleIdentityOAuthMcp(rpc("tools/call",{params:{
    name:"lifespace.request_user_delegation",
    arguments:{modelKey:"external_synthetic",operation:"update",reason:"One Provider write attempt"},
  }}),f.env);
  assert.ok(JSON.parse((await request.json()).result.content[0].text).approvalUrl);
  const executed=await handleIdentityOAuthMcp(rpc("tools/call",{params:{
    name:"lifespace.execute_user_delegation",
    arguments:{delegationId:"dlg_synthetic",modelKey:"external_synthetic",operation:"update",
      recordId:"rec_external_synthetic",data:{amount:8}},
  }}),f.env);
  assert.deepEqual(JSON.parse((await executed.json()).result.content[0].text),
    {id:"rec_external_synthetic",amount:8});
  const actual=f.calls.filter(c=>c.service==="CORE"&&c.init.method==="PATCH"
    && c.path.endsWith("/records/rec_external_synthetic"));
  assert.equal(actual.length,1);
  assert.equal(actual[0].init.headers["x-lifespace-delegation-id"],"dlg_synthetic");
});

test("MCP 2026 URL Elicitation MRTR resumes an Account-approved Delegation without a second request", async () => {
  const f=connectedFixture({mayDelegate:true,oauthScopes:"resources:read resources:write",approvalStatus:"pending"});
  const args={modelKey:"task",operation:"create",reason:" Synthetic user-approved task "};
  const meta={"io.modelcontextprotocol/clientCapabilities":{elicitation:{url:{}}}};
  const params={name:"lifespace.request_user_delegation",arguments:args};
  const original=await handleIdentityOAuthMcp(modernRpc("tools/call",{meta,params}),f.env);
  assert.equal(original.status,200);
  const pending=(await original.json()).result;
  assert.equal(pending.resultType,"input_required");
  assert.match(pending.requestState,/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/u);
  assert.equal(pending.inputRequests.lifespace_account_approval.method,"elicitation/create");
  assert.equal(pending.inputRequests.lifespace_account_approval.params.mode,"url");
  assert.equal(pending.inputRequests.lifespace_account_approval.params.url,
    "https://account.example.test/delegation?request_id=arq_"+"f".repeat(32));
  const callCount=()=>f.calls.filter(x=>x.service==="CORE"&&x.path.endsWith("/oauth-delegation-requests")
    &&x.init.method==="POST").length;
  assert.equal(callCount(),1);
  const reply={...params,requestState:pending.requestState,inputResponses:{
    lifespace_account_approval:{action:"accept"},
  }};
  const retryEarly=await handleIdentityOAuthMcp(modernRpc("tools/call",{meta,params:reply}),f.env);
  assert.equal((await retryEarly.json()).result.resultType,"input_required");
  assert.equal(callCount(),1);
  f.setApprovalStatus("approved");
  const approved=await handleIdentityOAuthMcp(modernRpc("tools/call",{meta,params:reply}),f.env);
  const data=(await approved.json()).result;
  assert.equal(data.resultType,"complete");
  assert.equal(JSON.parse(data.content[0].text).delegationId,"dlg_synthetic");
  assert.equal(callCount(),1);
  assert.equal(f.calls.some(x=>x.service==="CORE"&&x.path.endsWith("/records")&&x.init.method==="POST"),false);
  // Elicitation acknowledges Account approval; it never executes a mutation
  // or invents a Delegation, even when client echoes an 'accept' result.
  assert.equal(f.calls.filter(x=>x.service==="CORE"&&x.path.endsWith("/oauth-delegation-requests/arq_"+"f".repeat(32))).length,2);
});

test("composite URL elicitation resumes only after Account approves every exact operation",async()=>{
  const f=connectedFixture({mayDelegate:true,oauthScopes:"resources:read",approvalStatus:"pending"});
  const args={operations:[
    {modelKey:"task",operation:"query"},
    {modelKey:"task",operation:"get"},
    {modelKey:"task",operation:"file_read"},
  ],reason:"Read a synthetic attachment"};
  const meta={"io.modelcontextprotocol/clientCapabilities":{elicitation:{url:{}}}};
  const params={name:"lifespace.request_user_delegation",arguments:args};
  const start=await handleIdentityOAuthMcp(modernRpc("tools/call",{meta,params}),f.env);
  const pending=(await start.json()).result;
  assert.equal(pending.resultType,"input_required");
  assert.match(pending.inputRequests.lifespace_account_approval.params.message,/query.*get.*file_read/u);
  const reply={...params,requestState:pending.requestState,
    inputResponses:{lifespace_account_approval:{action:"accept"}}};
  const before=await handleIdentityOAuthMcp(modernRpc("tools/call",{meta,params:reply}),f.env);
  assert.equal((await before.json()).result.resultType,"input_required");
  f.setApprovalStatus("approved");
  const after=await handleIdentityOAuthMcp(modernRpc("tools/call",{meta,params:reply}),f.env);
  const finished=(await after.json()).result;
  assert.equal(finished.resultType,"complete");
  const result=JSON.parse(finished.content[0].text);
  assert.deepEqual(result.operations.map(op=>op.operation),["query","get","file_read"]);
  assert.ok(result.operations.every(op=>op.delegationId==="dlg_synthetic"));
  const tampered=await handleIdentityOAuthMcp(modernRpc("tools/call",{meta,params:{
    ...reply,arguments:{...args,operations:[...args.operations].reverse()},
  }}),f.env);
  assert.equal((await tampered.json()).error.code,-32602);
  assert.equal(f.calls.filter(x=>x.path.endsWith("/oauth-delegation-requests")
    &&x.init.method==="POST").length,1);
});

test("MCP MRTR refuses tampered, cross-context and declined URL-approval continuation", async () => {
  const f=connectedFixture({mayDelegate:true,oauthScopes:"resources:read resources:write"});
  const meta={"io.modelcontextprotocol/clientCapabilities":{elicitation:{url:{}}}};
  const args={modelKey:"task",operation:"create",reason:"Synthetic bound task approval"};
  const params={name:"lifespace.request_user_delegation",arguments:args};
  const start=await handleIdentityOAuthMcp(modernRpc("tools/call",{meta,params}),f.env);
  const state=(await start.json()).result.requestState;
  async function retry(override, fixture=f) {
    const response=await handleIdentityOAuthMcp(modernRpc("tools/call",{meta,params:{
      ...params,requestState:state,inputResponses:{lifespace_account_approval:{action:"accept"}},
      ...override,
    }}),fixture.env);
    return response.json();
  }
  // Mutate the first HMAC signature byte, not its final base64url character:
  // the old last-character substitution could be a no-op or alter only padding bits.
  const signatureStart=state.indexOf(".")+1;
  assert.ok(signatureStart>0 && signatureStart<state.length);
  const tamperedState=state.slice(0,signatureStart)
    +(state[signatureStart]==="A"?"B":"A")+state.slice(signatureStart+1);
  assert.notEqual(tamperedState,state);
  const tampered=await retry({requestState:tamperedState});
  assert.equal(tampered.error?.code,-32602,JSON.stringify(tampered));
  assert.equal((await retry({arguments:{...args,reason:"Unapproved different intent"}})).error.code,-32602);
  const changedClient=connectedFixture({mayDelegate:true,oauthScopes:"resources:read resources:write",
    introspectionOverrides:{client_id:"ocli_other_synthetic"}});
  assert.equal((await retry({},changedClient)).error.code,-32602);
  const changedUser=connectedFixture({mayDelegate:true,oauthScopes:"resources:read resources:write",
    introspectionOverrides:{sub:"usr_other_synthetic"}});
  assert.equal((await retry({},changedUser)).error.code,-32602);
  const malformed=await retry({inputResponses:{lifespace_account_approval:{action:"accept",delegationId:"dlg_attacker"}}});
  assert.equal(malformed.error.code,-32602);
  const cancel=await retry({inputResponses:{lifespace_account_approval:{action:"cancel"}}});
  assert.equal(cancel.result.isError,true);
  assert.match(cancel.result.content[0].text,/no Delegation was executed/u);
  assert.equal(f.calls.filter(x=>x.service==="CORE"&&x.init.method==="POST"
    &&x.path.endsWith("/oauth-delegation-requests")).length,1);
});

test("URL elicitation only activates for explicit modern client URL capability; legacy and form-only keep link",async()=>{
  const f=connectedFixture({mayDelegate:true,oauthScopes:"resources:read resources:write"});
  const params={name:"lifespace.request_user_delegation",
    arguments:{modelKey:"task",operation:"create",reason:"Synthetic backward compatible approval"}};
  for(const request of [
    rpc("tools/call",{params}),
    modernRpc("tools/call",{params}),
    modernRpc("tools/call",{params,meta:{"io.modelcontextprotocol/clientCapabilities":{elicitation:{form:{}}}}}),
  ]){
    const response=await handleIdentityOAuthMcp(request,f.env);
    const result=(await response.json()).result;
    assert.equal(result.resultType==="input_required",false);
    assert.match(result.content[0].text,/approvalUrl/u);
  }
  const rejected=await handleIdentityOAuthMcp(modernRpc("tools/call",{
    params:{...params,requestState:"fake-token"},
  }),f.env);
  assert.equal((await rejected.json()).error.code,-32602);
});

test("third-party OAuth Delegation unavailable when opt-in disabled or write Scope absent", async () => {
  const disabled=connectedFixture({mayDelegate:false,oauthScopes:"resources:read resources:write"});
  const list=await handleIdentityOAuthMcp(rpc("tools/list"),disabled.env);
  assert.ok(!(await list.json()).result.tools.some(x=>x.name==="lifespace.request_user_delegation"));
  const fake=await handleIdentityOAuthMcp(rpc("tools/call",{params:{
    name:"lifespace.request_user_delegation",arguments:{
      modelKey:"task",operation:"create",reason:"Please create one task",
    },
  }}),disabled.env);
  assert.equal((await fake.json()).error.code,-32602);
  const readOnly=connectedFixture({mayDelegate:true,oauthScopes:"resources:read"});
  const blocked=await handleIdentityOAuthMcp(rpc("tools/call",{headers:{
    "x-lifespace-mcp-scope-ceiling":"resources:read resources:write",
  },params:{
    name:"lifespace.request_user_delegation",arguments:{
      modelKey:"task",operation:"create",reason:"Please create one task",
    },
  }}),readOnly.env);
  assert.equal(blocked.status,403);
  assert.match(blocked.headers.get("www-authenticate")||"",/error="insufficient_scope"/u);
  const blockedMeta=(await blocked.json()).result._meta["mcp/www_authenticate"][0];
  assert.match(blockedMeta,/scope="resources:read resources:write"/u);
  assert.equal(readOnly.calls.some(x=>x.path.endsWith("/oauth-delegation-requests")),false);
});

test("Delegation tools advertise OAuth and provide bounded write Scope step-up", async () => {
  const f=connectedFixture({mayDelegate:true,oauthScopes:"resources:read"});
  const listed=await handleIdentityOAuthMcp(rpc("tools/list"),f.env);
  const list=(await listed.json()).result.tools;
  for(const name of [
    "lifespace.request_user_delegation",
    "lifespace.user_delegation_status",
    "lifespace.execute_user_delegation",
  ]){
    const tool=list.find(x=>x.name===name);
    assert.ok(tool,name);
    assert.deepEqual(tool.securitySchemes,[{type:"oauth2",scopes:["resources:read"]}]);
    assert.deepEqual(tool._meta.securitySchemes,tool.securitySchemes);
  }
  for(const operation of ["create","action:complete"]){
    const reply=await handleIdentityOAuthMcp(rpc("tools/call",{headers:{
      "x-lifespace-mcp-scope-ceiling":"resources:read resources:write",
    },params:{name:"lifespace.request_user_delegation",arguments:{
      modelKey:"task",operation,reason:"Synthetic authorized change test",
    }}}),f.env);
    assert.equal(reply.status,403);
    assert.match(reply.headers.get("www-authenticate")||"",/error="insufficient_scope"/u);
    const body=(await reply.json()).result;
    assert.equal(body.isError,true);
    const challenge=body._meta["mcp/www_authenticate"][0];
    assert.match(challenge,/scope="resources:read resources:write"/u);
    assert.match(challenge,/error="insufficient_scope"/u);
    assert.match(challenge,/oauth-protected-resource/u);
  }
  assert.equal(f.calls.some(x=>x.path.endsWith("/oauth-delegation-requests")),false);
});

test("Production and Staging advertise potentially upgradable writes but never grant them implicitly", async () => {
  const names=["lifespace.create.task","lifespace.delete.task","lifespace.query.task","lifespace.update.task"];
  const readOnly=connectedFixture({mutations:true,environment:"production",
    oauthScopes:"resources:read",advertisedAccess:["read","write"]});
  const catalog=await handleIdentityOAuthMcp(rpc("tools/list"),readOnly.env);
  assert.equal(catalog.status,200);
  const listedRead=(await catalog.json()).result.tools;
  assert.deepEqual(listedRead.map(t=>t.name),names);
  assert.deepEqual(listedRead.find(t=>t.name==="lifespace.create.task").securitySchemes,
    [{type:"oauth2",scopes:["resources:read","resources:write"]}]);
  const denied=await handleIdentityOAuthMcp(rpc("tools/call",{headers:{
    "x-lifespace-mcp-scope-ceiling":"resources:read resources:write",
  },params:{name:"lifespace.create.task",arguments:{
    spaceId:"spc_synthetic",data:{name:"Read Scope must not mutate"},
  }}}),readOnly.env);
  assert.equal(denied.status,403);
  assert.match(denied.headers.get("www-authenticate")||"",/scope="resources:read resources:write"/u);
  assert.equal(readOnly.calls.some(c=>c.path.includes("/_operations/")&&c.path.endsWith("/invoke")),false);
  const noGrant=connectedFixture({mutations:true,environment:"production",
    oauthScopes:"resources:read resources:write",advertisedAccess:["read"]});
  const withoutGrant=await handleIdentityOAuthMcp(rpc("tools/list"),noGrant.env);
  assert.deepEqual((await withoutGrant.json()).result.tools.map(t=>t.name),["lifespace.query.task"]);
  const production = connectedFixture({ mutations: true, environment: "production", oauthScopes: "resources:read resources:write", advertisedAccess: ["read", "write"] });
  const listed = await handleIdentityOAuthMcp(rpc("tools/list"), production.env);
  assert.deepEqual((await listed.json()).result.tools.map(t => t.name), [
    "lifespace.create.task", "lifespace.delete.task", "lifespace.query.task", "lifespace.update.task",
  ]);
  for (const [status, code] of [[400, "INVALID_OPERATION_ARGUMENTS"], [403, "CORE_PERMISSION_DENIED"], [409, "RECORD_VERSION_CONFLICT"]]) {
    const f = connectedFixture({ mutations: true, environment: "staging", oauthScopes: "resources:read resources:write", advertisedAccess: ["read", "write"], mutationStatus: status });
    const r = await handleIdentityOAuthMcp(rpc("tools/call", { params: { name: "lifespace.create.task", arguments: { spaceId: "spc_synthetic", data: { name: "Synthetic only" } } } }), f.env);
    assert.equal((await r.json()).result.content[0].text, code);
  }
});

test("combined current Identity context uses one private exchange; legacy rejection alone falls back",async()=>{
  for(const legacyIdentity of [false,true]){
    const f=connectedFixture({legacyIdentity});
    const result=await handleIdentityOAuthMcp(rpc("tools/list"),f.env);
    assert.equal(result.status,200);
    const paths=f.calls.filter(x=>x.service==="IDENTITY").map(x=>x.path);
    assert.deepEqual(paths,legacyIdentity
      ?["/oauth/execution-tokens","/oauth/introspect","/oauth/execution-tokens"]
      :["/oauth/execution-tokens"]);
    assert.equal(JSON.parse(f.calls[0].init.body).includeContext,true);
    assert.ok(!JSON.stringify(await result.json()).includes(TOKEN));
  }
});
test("combined denial or inconsistent context never falls back or reaches Core",async()=>{
  for(const [options,status] of [
    [{combinedStatus:{status:401,error:"invalid_token"}},401],
    [{combinedStatus:{status:401,error:"invalid_client"}},503],
    [{combinedStatus:{status:403,error:"insufficient_scope"}},403],
    [{combinedStatus:{status:503,error:"temporarily_unavailable"}},503],
    [{combinedContextOverrides:{resource:"https://other.example.com/mcp"}},503],
    [{combinedContextOverrides:{allow_user_authorization:true}},503],
    [{combinedContextOverrides:{scope:"resources:read resources:write"}},503],
    [{invalidExchange:true},503],
  ]){
    const f=connectedFixture(options);
    const response=await handleIdentityOAuthMcp(rpc("tools/list"),f.env);
    assert.equal(response.status,status);
    assert.deepEqual(f.calls.map(x=>x.path),["/oauth/execution-tokens"]);
  }
});

test("malformed or oversized protocol envelope retains authentication precedence",async()=>{
  const f=connectedFixture();
  f.revokeOAuth();
  const req=new Request(RESOURCE,{method:"POST",headers:{
    authorization:"Bearer "+TOKEN,"content-type":"application/json",
    accept:"application/json, text/event-stream",
  },body:"{"});
  assert.equal((await handleIdentityOAuthMcp(req,f.env)).status,401);
  assert.deepEqual(f.calls.map(x=>x.path),["/oauth/introspect"]);
  const valid=connectedFixture();
  const oversized=new Request(RESOURCE,{method:"POST",headers:{
    authorization:"Bearer "+TOKEN,"content-type":"application/json",
    accept:"application/json, text/event-stream",
  },body:"x".repeat(2*1024*1024)});
  assert.equal((await handleIdentityOAuthMcp(oversized,valid.env)).status,413);
  assert.deepEqual(valid.calls.map(x=>x.path),["/oauth/introspect"]);
});


test("delegated file read reports missing data.fileId before Core and keeps hidden errors coarse",async()=>{
  const fileId="fil_"+"a".repeat(32);
  const f=connectedFixture({mayDelegate:true,oauthScopes:"resources:read"});
  async function invoke(args,fixture=f){
    const response=await handleIdentityOAuthMcp(rpc("tools/call",{
      params:{name:"lifespace.execute_user_delegation",arguments:args},
    }),fixture.env);
    return response.json();
  }
  const base={delegationId:"dlg_synthetic",modelKey:"task",operation:"file_read",
    recordId:"rec_synthetic"};
  const missing=await invoke({...base,data:{fieldKey:"attachment"}});
  assert.equal(missing.error.code,-32602);
  assert.equal(missing.error.data.code,"MISSING_DELEGATION_ARGUMENT");
  assert.equal(missing.error.data.fieldPath,"data.fileId");
  assert.ok(missing.error.message.includes("data.fileId"));
  assert.equal(f.calls.some(x=>x.service==="CORE"&&x.path.endsWith("/file-downloads")),false);
  const denied=connectedFixture({mayDelegate:true,denied:true});
  const hidden=await invoke({...base,data:{fieldKey:"attachment",fileId}},denied);
  assert.equal(hidden.result.content[0].text,"CORE_PERMISSION_DENIED");
  assert.equal(hidden.result.structuredContent.code,"CORE_PERMISSION_DENIED");
  assert.ok(!JSON.stringify(hidden).includes("private denial"));
  assert.ok(!JSON.stringify(hidden).includes("rec_synthetic"));
});

test("delegated Create exposes only validated Core-owned field diagnostics",async()=>{
  const details={fieldPath:"data.category",reasonCode:"FIELD_INVALID_ENUM",
    repair:"Use an allowed value from the current authorized Model Contract."};
  const f=connectedFixture({
    mayDelegate:true,oauthScopes:"resources:read resources:write",mutationStatus:400,
    coreFieldError:{code:"INVALID_RESOURCE",message:"SECRET Core raw message",details},
  });
  const response=await handleIdentityOAuthMcp(rpc("tools/call",{params:{
    name:"lifespace.execute_user_delegation",arguments:{
      delegationId:"dlg_synthetic",modelKey:"task",operation:"create",
      data:{name:"synthetic",category:"invalid-value"},
    },
  }}),f.env);
  const result=(await response.json()).result;
  assert.equal(result.isError,true);
  assert.equal(result.content[0].text,
    "INVALID_MUTATION_ARGUMENTS at data.category (FIELD_INVALID_ENUM): "
      +"Use an allowed value from the current authorized Model Contract.");
  assert.deepEqual(result.structuredContent,{
    code:"INVALID_MUTATION_ARGUMENTS",...details,
  });
  assert.ok(!JSON.stringify(result).includes("SECRET Core raw message"));
  assert.ok(!JSON.stringify(result).includes("invalid-value"));
});

test("delegated model diagnostics fail closed when Core lacks safe detail or returns malformed field",async()=>{
  const base={delegationId:"dlg_synthetic",modelKey:"task",operation:"create",data:{name:"synthetic"}};
  for(const error of [
    {code:"INVALID_RESOURCE",message:"SENSITIVE",details:{fieldPath:"spaceId",reasonCode:"FIELD_REQUIRED",repair:"Do not share"}},
    {code:"INVALID_RESOURCE",message:"SENSITIVE",details:{fieldPath:"data.name",reasonCode:"UNKNOWN_PRIVATE",repair:"Do not share"}},
    {code:"INVALID_RESOURCE",message:"SENSITIVE",details:{fieldPath:"data.name",reasonCode:"FIELD_REQUIRED",repair:"private-url https://internal.example.com"}},
    {code:"SYNTHETIC_PROVIDER_ERROR",message:"SENSITIVE",details:{fieldPath:"data.name",reasonCode:"FIELD_REQUIRED",repair:"Do not share"}},
  ]){
    const f=connectedFixture({mayDelegate:true,oauthScopes:"resources:read resources:write",
      mutationStatus:422,coreFieldError:error});
    const response=await handleIdentityOAuthMcp(rpc("tools/call",{params:{
      name:"lifespace.execute_user_delegation",arguments:base,
    }}),f.env);
    const result=(await response.json()).result;
    assert.equal(result.isError,true);
    assert.equal(result.content[0].text,"INVALID_MUTATION_ARGUMENTS");
    assert.equal(result.structuredContent.fieldPath,undefined);
    assert.ok(!JSON.stringify(result).includes("SENSITIVE"));
    assert.ok(!JSON.stringify(result).includes("internal.example.com"));
  }
});

test("Core mutation validation remains authoritative and provides non-leaking retry guidance",async()=>{
  const f=connectedFixture({mayDelegate:true,oauthScopes:"resources:read resources:write",
    mutationStatus:422});
  const response=await handleIdentityOAuthMcp(rpc("tools/call",{
    params:{name:"lifespace.execute_user_delegation",arguments:{
      delegationId:"dlg_synthetic",modelKey:"task",operation:"create",
      data:{unsupported:"synthetic-only"},
    }},
  }),f.env);
  const result=(await response.json()).result;
  assert.equal(result.isError,true);
  assert.equal(result.content[0].text,"INVALID_MUTATION_ARGUMENTS");
  assert.equal(result.structuredContent.code,"INVALID_MUTATION_ARGUMENTS");
  assert.match(result.structuredContent.repair,/Model Contract/u);
  assert.match(result.structuredContent.repair,/reuse its fil_/u);
  assert.ok(!JSON.stringify(result).includes("synthetic write failure"));
});

test("direct and represented file reads return the canonical descriptor without proxying bytes",async(t)=>{
  const fileId="fil_"+"a".repeat(32);
  const url="https://files.example.com/synthetic-download?fixture=not-a-real-signature";
  const fileReadDescriptor={id:fileId,name:"synthetic.pdf",contentType:"application/pdf",size:25*1024*1024,createdAt:"2026-01-01T00:00:00.000Z",url,expiresAt:new Date(Date.now()+120000).toISOString()};
  let transfers=0;
  t.mock.method(globalThis,"fetch",async()=>{transfers++;throw Error("Adapter must not fetch the file");});
  const f=connectedFixture({mcpOperations:["file_read"],fileReadDescriptor,mayDelegate:true});
  const listed=await handleIdentityOAuthMcp(rpc("tools/list"),f.env);
  assert.ok((await listed.json()).result.tools.some(tool=>tool.name==="lifespace.file_read.task"));
  const data={fieldKey:"attachment",fileId};
  const direct={name:"lifespace.file_read.task",arguments:{spaceId:"spc_synthetic",recordId:"rec_synthetic",data}};
  const delegated={name:"lifespace.execute_user_delegation",arguments:{delegationId:"dlg_synthetic",modelKey:"task",operation:"file_read",recordId:"rec_synthetic",data}};
  for(const params of [direct,delegated]){
    const reply=await handleIdentityOAuthMcp(rpc("tools/call",{params}),f.env);
    assert.equal(reply.status,200);
    assert.equal(reply.headers.get("cache-control"),"no-store");
    const result=(await reply.json()).result;
    assert.equal(result.isError,undefined);
    assert.deepEqual(result.structuredContent,fileReadDescriptor);
    assert.deepEqual(result.content,[{type:"text",text:JSON.stringify(fileReadDescriptor)}]);
  }
  const denied=connectedFixture({mcpOperations:["file_read"],fileReadDescriptor,mayDelegate:true,denied:true});
  for(const params of [direct,delegated]){
    const reply=await handleIdentityOAuthMcp(rpc("tools/call",{params}),denied.env);
    const result=(await reply.json()).result;
    assert.equal(result.isError,true);
    assert.ok(!JSON.stringify(result).includes(url));
  }
  const old=connectedFixture({mcpOperations:["get"],fileReadDescriptor});
  const stale=await handleIdentityOAuthMcp(rpc("tools/call",{params:direct}),old.env);
  assert.ok((await stale.json()).error);
  assert.equal(transfers,0);
});


test("native file_upload projects signed PUT session and completion without transferring bytes",async(t)=>{
  const uploadId="upl_"+"a".repeat(32);
  const fileId="fil_"+"b".repeat(32);
  const url="https://files.example.com/synthetic-upload?fixture=not-a-real-signature";
  const fileUploadDescriptor={id:uploadId,destination:"native",upload:{method:"PUT",url,headers:{"content-type":"application/pdf"},expiresAt:new Date(Date.now()+900000).toISOString()}};
  const fileUploadCompleted={id:fileId,name:"synthetic.pdf",contentType:"application/pdf",size:123,createdAt:new Date().toISOString()};
  let transfers=0;
  t.mock.method(globalThis,"fetch",async()=>{transfers++;throw Error("Adapter must not transfer bytes");});
  const options={mcpOperations:["file_upload"],fileUploadDescriptor,fileUploadCompleted,mayDelegate:true,oauthScopes:"resources:read resources:write",advertisedAccess:["read","write"]};
  const f=connectedFixture(options);
  const listed=await handleIdentityOAuthMcp(rpc("tools/list"),f.env);
  const tool=(await listed.json()).result.tools.find(tool=>tool.name==="lifespace.file_upload.task");
  assert.ok(tool);
  assert.deepEqual(tool.securitySchemes,[{type:"oauth2",scopes:["resources:read","resources:write"]}]);
  assert.equal(tool.annotations.readOnlyHint,false);
  assert.equal(tool.annotations.idempotentHint,false);
  const direct=data=>({name:"lifespace.file_upload.task",arguments:{spaceId:"spc_synthetic",data}});
  const delegated=data=>({name:"lifespace.execute_user_delegation",arguments:{delegationId:"dlg_synthetic",modelKey:"task",operation:"file_upload",data}});
  const begin={phase:"begin",fieldKey:"attachment",name:"synthetic.pdf",contentType:"application/pdf",size:123};
  const complete={phase:"complete",uploadId};
  for(const build of [direct,delegated]){
    for(const [data,expected] of [[begin,fileUploadDescriptor],[complete,fileUploadCompleted]]){
      const reply=await handleIdentityOAuthMcp(rpc("tools/call",{params:build(data)}),f.env);
      assert.equal(reply.status,200);
      assert.equal(reply.headers.get("cache-control"),"no-store");
      assert.deepEqual((await reply.json()).result.structuredContent,expected);
    }
  }
  const calls=f.calls.filter(x=>x.service==="CORE"&&x.path.includes("/file-uploads"));
  assert.equal(calls.length,2);
  assert.deepEqual(JSON.parse(calls[0].init.body),{fieldKey:"attachment",name:"synthetic.pdf",contentType:"application/pdf",size:123});
  assert.equal(calls[1].path,"/api/v1/spaces/spc_synthetic/models/task/file-uploads/"+uploadId+"/complete");
  assert.equal(calls[1].init.body,undefined);
  const readOnly=connectedFixture({...options,oauthScopes:"resources:read"});
  for(const params of [direct(begin),delegated(complete)]){
    // The live Core ingress supplies this current Server scope ceiling.
    const reply=await handleIdentityOAuthMcp(rpc("tools/call",{headers:{
      "x-lifespace-mcp-scope-ceiling":"resources:read resources:write",
    },params}),readOnly.env);
    assert.equal(reply.status,403);
    assert.match(reply.headers.get("www-authenticate")||"",/error="insufficient_scope"/u);
  }
  assert.equal(readOnly.calls.some(x=>x.service==="CORE"&&(x.path.includes("/file-uploads")||x.path.endsWith("/invoke"))),false);
  const denied=connectedFixture({...options,denied:true});
  for(const params of [direct(begin),delegated(complete)]){
    const reply=await handleIdentityOAuthMcp(rpc("tools/call",{params}),denied.env);
    const result=(await reply.json()).result;
    assert.equal(result.isError,true);
    assert.ok(!JSON.stringify(result).includes(url));
  }
  assert.equal(transfers,0);
});


test("OAuth MCP Batch direct and represented calls forward once and preserve the canonical payload",async()=>{
  const options={mutations:true,advertisedAccess:["read","write"],oauthScopes:"resources:read resources:write",mcpOperations:["batch_create"]};
  const data={atomicConsistency:false,operations:[{modelKey:"task",operation:"create",data:{name:"Synthetic one"}},{modelKey:"task",operation:"create",data:{name:"Synthetic two"}}]};
  const call=(f,name,args)=>handleIdentityOAuthMcp(rpc("tools/call",{params:{name,arguments:args}}),f.env);
  const direct=connectedFixture(options);
  const listed=await handleIdentityOAuthMcp(rpc("tools/list"),direct.env);
  assert.ok((await listed.json()).result.tools.some(t=>t.name==="lifespace.batch_create.task"));
  const dr=await (await call(direct,"lifespace.batch_create.task",{spaceId:"spc_synthetic",data})).json();
  assert.notEqual(dr.result?.isError,true);assert.ok(dr.result);
  const invocations=direct.calls.filter(x=>x.service==="CORE"&&x.path.endsWith("/invoke"));
  assert.equal(invocations.length,1);assert.deepEqual(JSON.parse(invocations[0].init.body),{arguments:{spaceId:"spc_synthetic",data}});
  const represented=connectedFixture({...options,mayDelegate:true,zeroDirectCatalog:true});
  const args={delegationId:"dlg_synthetic",modelKey:"task",operation:"batch_create"};
  const desc=await (await call(represented,"lifespace.describe_user_delegation",args)).json();
  assert.notEqual(desc.result?.isError,true);assert.ok(desc.result);
  const result=await (await call(represented,"lifespace.execute_user_delegation",{...args,data})).json();
  assert.notEqual(result.result?.isError,true);assert.equal(JSON.parse(result.result.content[0].text).items.length,2);
  const batches=represented.calls.filter(x=>x.path.endsWith("/models/batch"));
  assert.equal(batches.length,1);assert.deepEqual(JSON.parse(batches[0].init.body),data);
  const bad=await (await call(represented,"lifespace.execute_user_delegation",{...args,data:{operations:[{modelKey:"other",operation:"create",data:{}}]}})).json();
  assert.equal(bad.error.code,-32602);assert.equal(represented.calls.filter(x=>x.path.endsWith("/models/batch")).length,1);
  const denied=connectedFixture({...options,mayDelegate:true,denied:true});
  const refused=await (await call(denied,"lifespace.execute_user_delegation",{...args,data})).json();
  assert.equal(refused.result.isError,true);assert.ok(!JSON.stringify(refused).includes("private denial"));
});


test("full current operation catalogs above 128 KiB retain schemas, scopes and fresh authority", async () => {
  const f = connectedFixture({modelCount: 12, mutations: true,
    advertisedAccess:["read","write"], oauthScopes:"resources:read resources:write",
    mcpOperations:["query","get","create","update","delete","batch_create","batch_update","batch_delete"]});
  const original=f.env.CORE.fetch;
  let catalogBytes=0;
  f.env.CORE.fetch=async(url,init)=>{
    const response=await original(url,init);
    if(!new URL(url).pathname.endsWith("/_discovery/operations") || !response.ok) return response;
    const payload=await response.json();
    if(!new URL(url).searchParams.has("modelKey")){
      for(const row of payload.data.operations){
        row.inputSchema.properties.spaceId.description="Synthetic schema documentation. ".repeat(80);
      }
      catalogBytes=new TextEncoder().encode(JSON.stringify(payload)).length;
    }
    return Response.json(payload);
  };
  for(const makeRequest of [rpc,modernRpc]){
    const response=await handleIdentityOAuthMcp(makeRequest("tools/list"),f.env);
    assert.equal(response.status,200);
    assert.ok(catalogBytes>128*1024 && catalogBytes<2*1024*1024);
    const tools=(await response.json()).result.tools;
    assert.equal(tools.length,96);
    const create=tools.find(t=>t.name==="lifespace.create.task_00");
    assert.deepEqual(create.inputSchema.properties.spaceId.enum,["spc_synthetic"]);
    assert.deepEqual(create.securitySchemes[0].scopes,["resources:read","resources:write"]);
    assert.ok(tools.some(t=>t.name==="lifespace.batch_create.task_11"));
  }
  f.revokeOAuth();
  const denied=await handleIdentityOAuthMcp(rpc("tools/list"),f.env);
  assert.equal(denied.status,401);
});

test("full catalog byte limit is inclusive; oversized and filtered results fail closed", async () => {
  const f=connectedFixture();
  const original=f.env.CORE.fetch;
  let size=2*1024*1024;
  f.env.CORE.fetch=async(url,init)=>{
    const response=await original(url,init);
    if(!new URL(url).pathname.endsWith("/_discovery/operations") || !response.ok) return response;
    const payload=await response.json();
    const row=payload.data.operations[0];
    row.inputSchema.properties.spaceId.description="";
    const baseBytes=new TextEncoder().encode(JSON.stringify(payload)).length;
    // Non-ASCII text proves the limit counts UTF-8 bytes, not characters.
    const n=size-baseBytes;
    row.inputSchema.properties.spaceId.description="界".repeat(Math.floor(n/3))+"x".repeat(n%3);
    const body=JSON.stringify(payload);
    assert.equal(new TextEncoder().encode(body).length,size);
    return new Response(body,{headers:{"content-type":"application/json"}});
  };
  const atLimit=await handleIdentityOAuthMcp(rpc("tools/list"),f.env);
  assert.equal(atLimit.status,200);
  assert.equal((await atLimit.json()).result.tools.length,1);
  size+=1;
  const overLimit=await handleIdentityOAuthMcp(rpc("tools/list"),f.env);
  assert.equal(overLimit.status,503);
  assert.deepEqual(await overLimit.json(),{error:"CORE_RESULT_TOO_LARGE"});
  size=128*1024+1;
  const filtered=await handleIdentityOAuthMcp(rpc("tools/call",{
    params:{name:"lifespace.query.task",arguments:{spaceId:"spc_synthetic"}},
  }),f.env);
  assert.equal(filtered.status,503);
  assert.deepEqual(await filtered.json(),{error:"CORE_RESULT_TOO_LARGE"});
});

test("business results retain the 128 KiB byte limit independently of catalog size", async () => {
  const f=connectedFixture();
  const original=f.env.CORE.fetch;
  f.env.CORE.fetch=async(url,init)=>{
    const response=await original(url,init);
    if(!new URL(url).pathname.endsWith("/invoke") || !response.ok) return response;
    return Response.json({data:{items:[{title:"界".repeat(50000)}]}});
  };
  const response=await handleIdentityOAuthMcp(rpc("tools/call",{
    params:{name:"lifespace.query.task",arguments:{spaceId:"spc_synthetic"}},
  }),f.env);
  assert.equal(response.status,200);
  const result=(await response.json()).result;
  assert.equal(result.isError,true);
  assert.equal(result.content[0].text,"CORE_RESULT_TOO_LARGE");
  assert.equal(result.structuredContent,undefined);
});
