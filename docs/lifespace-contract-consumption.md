## File operation projection is origin-neutral (development contract clarification)

MCP receives only the already-authorized `modelKey`, operation name, input schema, required OAuth scopes and opaque operation reference returned by Core. It **must never inspect Native/External origin, storage location or Provider identity to infer a file capability or choose an upload/download implementation**. Core/Provider decides whether a selected model field supports `file_read` or `file_upload`, and Core validates every transfer/Delegation; the Adapter only publishes permitted operations and forwards the canonical transfer descriptor/result. Both files and model semantics remain LifeSpace-owned.

The currently implemented Core catalog candidate still publishes these file operations only for supported Native fields. This rule does **not** claim External file transfer support or a deployed production feature. External coverage depends on a later Core/Provider capability projection and matching canonical file result contract, with the same Adapter code unchanged.

## Native File upload contract / 文件上传契约（candidate）

Core Generic Operations 0.5.0 adds the existing native File upload lifecycle as one explicitly selected write capability with begin and complete phases. The canonical Kernel FileUploadSessionResponse, temporary signed PUT, verification and permanent File publication already serve independent REST clients; only the exact OAuth Model/Server execution projection was missing. Core owns both-phase authorization, writable field selection, session/actor binding, limits and completion. The adapter merely projects schemas, dispatches the exact operation and returns the canonical descriptor or File metadata. Clients transfer bytes directly and attach using a separately authorized record mutation. Single-use Delegation is not supported by the existing multi-step File lifecycle; represented upload requires timed or until-revoked approval. Older catalogs remain compatible without file_upload. No binary proxy, additional storage, extra MIME/size policy or ALOHA-specific contract. External provider upload and record icons are not included in this native slice.

## Native File upload projection (candidate)

Consumes Core Generic Operation Projection 0.5.0 and canonical Kernel FileUploadSessionResponse and completion. The stable reusable capability is already owned and consumed by native API clients. Only a minimal exact-model current-Server OAuth authorization projection is needed in Core; the Adapter cannot safely widen its execution paths or recreate session authorization. The Adapter maps the two phases and current descriptor without storing files or forwarding bytes. Both phases require write Scope; represented operation requires repeated Delegation. Older Core catalogs remain compatible. No dependency on any specific Agent or application.

## Native File read contract / 文件读取契约（candidate）

Consumes Core Generic Operation Projection 0.4.0 and existing native FileDownloadResponse. Core already owns record/file link, permission, policy, expiry and single-use consumption; the OAuth-selected Space and exact operation previously lacked a permitted file execution surface, so the minimal Core projection is necessary rather than an Adapter-specific permission check. The Adapter uses the ordinary result envelope to return the existing short-lived download descriptor; direct transfer and file processing belong to the authorized client. No binary proxy or Adapter-specific byte caps. Treat the URL as a bearer credential, never as durable File identity. No ALOHA or client-specific dependency is introduced. Older Core catalogs without file_read remain supported; enable the new Server selection only after compatible Adapter deployment. Direct client transfer and Staging byte integrity are independent acceptance gates.

## 2026-11-09 · Operation prerequisite scopes / 操作权限先决条件

Current Core Generic Operation Projection `apps/core/mcp-operations.openapi.yaml` Candidate 0.2.0 carries `requiredScopes` alongside an opaque operation selector and canonical input JSON Schema. MCP must project this field to per-tool OAuth `securitySchemes`, never assume all Actions require write, and never treat a discoverable write tool as proof the token may execute it. Core's own current Agent Grant and Server policy gate preview; the unmodified token and runtime policy gate execution. Missing/invalid Core descriptor scopes fail closed, rather than reverting to a shadow Adapter-local classification.

# LifeSpace Contract Consumption（LifeSpace 契约消费规则）

## Purpose（目的）

LifeSpace Adapters consumes LifeSpace contracts; it does not redefine them.

This document records how adapter code must bind to canonical LifeSpace contract sources and how compatibility is handled without creating a second source of truth.

## Canonical sources（权威来源）

The owning repository is [`huangshirui/LifeSpace`](https://github.com/huangshirui/LifeSpace).

| Contract / semantics | Canonical source |
| --- | --- |
| Identity application/user/service surface | `apps/identity/openapi.yaml` |
| Core Kernel surface | `apps/core/openapi.yaml` |
| Contract ownership/versioning rules | `docs/contracts.md` |
| Authority / Grants / current permission semantics | `docs/permissions.md` and related auth docs |
| Agent execution / Delegation semantics | `docs/agent-ready.md` |
| Ordinary model schema/action syntax | immutable generated `mct_*` Model Contract Revision |
| Model Definition / Policy / Capability semantics | `docs/model-definition-spec.md` + published Registry/contract evidence |
| Canonical Query semantics | `docs/canonical-query.md` + generated `query.canonical` semantic detail |
| Verified behavior | LifeSpace automated tests |

Do not copy these into this repository as editable canonical definitions.

## Compatibility baseline（兼容基线）

At repository bootstrap on **2026-09-05**, the observed LifeSpace baseline was Identity Application Contract `0.6.0` and Core Kernel `0.23.0`. Those numbers remain historical evidence only.

The MCP query Projection Core originally aligned to the first `query.canonical` descriptor shipped around Core Kernel `0.36.0`. The current alignment target is the **current Canonical Query descriptor** after the composition correction represented by LifeSpace PR #242:

- Canonical invocation is `POST /api/v1/spaces/{spaceId}/models/{modelKey}/records/query`;
- Search and Filter are parallel candidate-selection facets combined by intersection;
- Sort applies after candidate selection;
- Pagination uses the opaque cursor contract;
- typed filter targets/operators and temporal range operands remain owned by LifeSpace.

The adapter does not infer a Kernel version number for this semantic correction. It consumes the descriptor shape actually published by the compatible LifeSpace deployment and fails closed when required semantics are missing or unsupported.

`modelKey` remains the sole ordinary-model Runtime address and canonical execution paths are `/api/v1/spaces/{spaceId}/models/{modelKey}/records/...`.

This repository does not silently follow every future Kernel revision. A future incompatible representation must be intentionally reviewed and covered by adapter tests before it becomes a declared compatibility target.

## Progressive Runtime Discovery（渐进式运行时发现）

For MCP and other context-sensitive protocol surfaces, the default coarse discovery source is:

```text
GET /api/v1/me/_discovery/inventory
```

The inventory preserves current Space/access edges while keeping model semantics compact. Once the adapter selects a model for the current tool surface, fetch only that model's static semantic detail through the inventory-published path template, currently:

```text
GET /api/v1/spaces/{spaceId}/_discovery/models/{modelKey}
```

The adapter must verify the selected detail's `(key, version, schemaHash)` against the inventory entry and fail closed on drift. One visible Space is sufficient to fetch the static detail; all readable Spaces from inventory remain distinct execution targets.

Full discovery surfaces remain available:

```text
GET /api/v1/me/_discovery
GET /api/v1/spaces/{spaceId}/_discovery
```

They are fallback inputs, not the universal MCP `tools/list` source.

All Runtime Discovery responses are evaluated by LifeSpace using current authority state. The adapter must consume this projection rather than enumerate all published models or independently merge `/me/spaces` into an authorization result.

Runtime Discovery is not execution authorization. Revoked Membership, Grant, Delegation or Application access must still be denied by the subsequent canonical LifeSpace call even if a client holds stale discovery state.

## Canonical Query and Time Semantics（统一查询与时间语义）

MCP query projection consumes `query.canonical` rather than reconstructing legacy transport parameters.

Required semantic inputs are:

- `invocation`: the canonical structured POST query operation;
- `composition`: Search + Filter candidate selection by intersection, followed by Sort and cursor Pagination;
- `search`: whether keyword Search exists and its bounds;
- `filter.targets`: fields, semantic kinds, value types, allowed operators, nullability and any current-actor aliases;
- `sort`: fields, directions, maximum criteria, NULL-last behavior and stable tie-breaking;
- `pagination`: bounded limit and opaque cursor behavior.

The protocol projection is intentionally smaller than the Core contract:

```text
MCP Agent input
  search: string
  filters[]: simple typed predicates combined with AND
  sort[]
  limit
  cursor
  advancedFilter: optional nested Canonical Filter AST
        ↓ deterministic lowering
LifeSpace Canonical Query
  search: { text }
  filter: Predicate | AND/OR AST
  sort
  page
```

Rules:

- `filters[]` and `advancedFilter` are mutually exclusive;
- multiple simple filters compile to `{ and: [...] }`;
- `advancedFilter` is reserved for genuinely nested Boolean logic and is not the default Agent schema;
- `local_date_window`, `date` and `instant` range operands are forwarded unchanged; Core alone owns IANA-timezone and DST conversion;
- adapters do not expose Standard Query / Capability Query modes;
- legacy `query.filters`, `query.comparisons`, and `query.capabilityQueries` do not create parallel MCP tools.

This protocol simplification is not a second semantic query language. Every accepted MCP argument deterministically maps to the same Canonical Query contract owned by LifeSpace.

## Ordinary Model Contract Revisions（普通模型契约修订）

Ordinary model CRUD/query/action syntax is intentionally absent from the handwritten Core Kernel OpenAPI. It belongs to immutable generated `mct_*` Model Contract Revisions.

Adapter rules:

- do not hand-author a second generic model API;
- use the active/selected Model Contract Revision as exact schema evidence when concrete request/response syntax is required beyond what progressive semantic detail explicitly publishes;
- do not assume one `mct_*` ID is globally identical across staging/production or independently evolved environments;
- do not use environment-local Registry version numbers as global semantic identity;
- preserve model `key`, `schemaHash` and contract metadata needed to prove compatibility;
- execute ordinary model operations through `/api/v1/spaces/{spaceId}/models/{modelKey}/records/...` rather than maintaining a modelKey-to-route translation table;
- treat historical `route` values only as historical representation, never as current Model identity;
- do not emit or depend on LifeSpace Core's fixed legacy compatibility aliases in new adapter configuration.

## Kernel vs Platform Admin（内核与平台管理）

Core/Identity Platform Admin companion contracts are privileged control-plane surfaces. They are not ordinary Agent-facing capability sources and are excluded from the default adapter surface.

A protocol adapter must never discover or expose platform-admin operations just because it can reach the same Worker host.

## Compatibility policy（兼容策略）

Each implemented adapter slice must declare:

1. minimum/supported Identity Application Contract version if Identity endpoints are consumed directly;
2. required Core semantic/contract features;
3. required Runtime Discovery features;
4. Model Contract features/annotations it can safely project;
5. explicit behavior when an upstream contract is newer or unsupported.

Prefer **fail closed（失败关闭）** for semantics the protocol adapter cannot safely represent. Hiding or narrowing an unsupported operation is safer than emitting a tool whose input/authorization/concurrency semantics are wrong.

The current MCP query adapter has no production compatibility obligation to the earlier recursive-filter Tool schema or legacy Capability Query surface. It cuts directly to the accepted Agent-friendly projection and rejects unsupported descriptor shapes rather than maintaining parallel modes.

## Testing contract assumptions（契约假设测试）

Tests in this repository must prove adapter behavior against explicit upstream contract assumptions.

Acceptable approaches include:

- minimal Synthetic Fixtures（合成夹具） that exercise a documented contract shape;
- generated fixtures pinned to an explicit public LifeSpace contract/revision with provenance;
- integration tests against a dedicated test/staging environment when credentials are injected securely.

The MCP fixtures are synthetic and model the current Progressive Discovery + Canonical Query composition semantics. A fixture is test evidence, not a new canonical contract. If fixture and LifeSpace disagree, LifeSpace wins and the adapter must be updated.

## External Model Adapter v1 / 外部模型适配器

The provider-facing Notion adapter explicitly consumes LifeSpace `apps/core/external-adapter.contract.json` version 1 and the boundaries in `docs/external-models.md`. External fields use the same LifeSpace Canonical Field Language as Native models; the Provider adapter chooses only the canonical types/capabilities it can map safely and does not own a second type system. Provider field codecs/schema/query translation remain adapter-owned. Core consumes only the compatible projection. This contract is independent from Native immutable mct revisions. The tested MCP External query projection loads dynamic Space-scoped descriptors and preserves Provider-defined ordering without fabricating a Native version. Unsupported or stale descriptors fail closed; MCP mutation/action projection and transport remain unimplemented.

## Dynamic External business models

External inventory entries use `(spaceId,key,schemaHash)` rather than a Native immutable model version. One business key can have different schemas in different Spaces. Load and verify each readable entry separately; never project one Space's fields over another. MCP emits one query tool/binding per External Space entry using the canonical query descriptor, preserves provider-defined ordering and Core-owned current authority, and rejects drift. External output has no Native record version. No Provider payload is cached or mirrored by this projection. This is a tested projection slice, not a deployed MCP transport/server.

## Staging Native write candidate / Staging 原生写入候选

Development-only Agent Direct CRUD is gated by Staging + explicit read/write
OAuth consent + Core's exact current model contract and authority preview.
Production remains read-only; User Delegation is not implicitly enabled.
Contract, argument and deployment details: [MCP adapter](mcp-adapter.md).


## Optional Content operations (development candidate)

Content is an independently useful, reusable LifeSpace record child capability for REST consumers and protocol adapters, not an MCP data model. Core owns storage, types, parent authority, independent version and Change evidence, file binding, current model capability and operation selection. The existing generic catalog provides six new operation names: content_list, content_create, content_update, content_delete, content_file_read, content_file_upload. The Adapter projects the current Core descriptors and forwards arguments (including parent recordId and, for applicable operations, entryId); exact represented execution maps the approved operation to the canonical child route. No Adapter-owned Content metadata, grants, or file bytes. The adapter supports old catalogs without Content; the feature requires a compatible Core/Account and explicit selection. Candidate only, not deployment evidence.