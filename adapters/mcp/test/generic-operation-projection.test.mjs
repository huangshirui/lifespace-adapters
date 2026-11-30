import {test} from "node:test";
import assert from "node:assert/strict";
import {projectCoreOperationCatalog,buildCoreOperation} from "../src/generic-operation-projection.mjs";
const spaceId="spc_synthetic";
function operation(modelKey,operation,ordinal){
  return {modelKey,operation,operationRef:"op_"+ordinal.toString(16).padStart(64,"a"),
    display:modelKey,title:operation+" "+modelKey,description:"Core current permitted operation",
    requiredScopes:["query","get"].includes(operation)?["resources:read"]:["resources:read","resources:write"],
    inputSchema:{type:"object",additionalProperties:false,
      properties:{spaceId:{type:"string",enum:[spaceId]},
        recordId:{type:"string",minLength:1},data:{type:"object"}},
      required:["spaceId",...(["query","create","update","delete"].includes(operation)?["data"]:[])]}};
}
test("one uniform tool contract for Kernel Person, dynamic External, Native and Actions",()=>{
  // The Core projection intentionally does not disclose storage origin.
  const manifest={operations:[
    operation("person","query",1),
    operation("person","create",2),
    operation("event","create",3),
    operation("task","get",4),
    operation("event","action:complete",5),
  ]};
  const result=projectCoreOperationCatalog(manifest,spaceId);
  assert.deepEqual(result.tools.map(x=>x.name).sort(),[
    "lifespace.action.event.complete","lifespace.create.event",
    "lifespace.create.person","lifespace.get.task","lifespace.query.person",
  ].sort());
  // Tool declarations must guide scope-aware MCP clients without granting
  // authority beyond the Core-owned current operation projection.
  for(const tool of result.tools){
    const read=tool.name==="lifespace.get.task"||tool.name==="lifespace.query.person";
    const expected=[{type:"oauth2",scopes:read?["resources:read"]:["resources:read","resources:write"]}];
    assert.deepEqual(tool.securitySchemes,expected,tool.name);
    assert.deepEqual(tool._meta.securitySchemes,expected,tool.name);
    assert.equal(tool.annotations.readOnlyHint,read,tool.name);
  }
  for(const [name,binding] of Object.entries(result.bindings)){
    assert.deepEqual(Object.keys(binding).sort(),["kind","modelKey","operationRef","requiredScopes","spaceId"].sort(),name);
    const input={spaceId,data:{title:"Synthetic only"}};
    const op=buildCoreOperation(binding,input);
    assert.equal(op.method,"POST");
    assert.match(op.path,/^\/api\/v1\/spaces\/spc_synthetic\/_operations\/op_[a-f0-9]{64}\/invoke$/u);
    assert.deepEqual(op.body,{arguments:input});
    assert.ok(!JSON.stringify(binding).includes("person_directory"));
    assert.ok(!JSON.stringify(binding).includes("external"));
    assert.ok(!JSON.stringify(binding).includes("provider"));
  }
});
test("Core dictates OAuth scope including read-only Action; forged scope data fails closed",()=>{
  const readAction={...operation("event","action:inspect",9),requiredScopes:["resources:read"]};
  const projected=projectCoreOperationCatalog({operations:[readAction]},spaceId);
  const tool=projected.tools[0];
  assert.deepEqual(tool.securitySchemes,[{type:"oauth2",scopes:["resources:read"]}]);
  assert.equal(tool.annotations.readOnlyHint,false);
  assert.deepEqual(projected.bindings[tool.name].requiredScopes,["resources:read"]);
  for(const invalid of [[],["resources:write"],["resources:read","resources:manage"],
    ["resources:read","resources:write","resources:manage"]]){
    assert.throws(()=>projectCoreOperationCatalog({operations:[{...readAction,requiredScopes:invalid}]},spaceId));
  }
  assert.throws(()=>projectCoreOperationCatalog({operations:[{
    ...operation("event","create",1),requiredScopes:["resources:read"],
  }]},spaceId));
});
test("core operation projection is fail-closed for duplicate, cross-Space and forged selectors",()=>{
  const a=operation("task","query",1);
  assert.throws(()=>projectCoreOperationCatalog({operations:[a,a]},spaceId));
  assert.throws(()=>projectCoreOperationCatalog({operations:[{...a,operationRef:"../../admin"}]},spaceId));
  assert.throws(()=>projectCoreOperationCatalog({operations:[{...a,inputSchema:{type:"object",properties:{spaceId:{type:"string",enum:["spc_other"]}},required:["spaceId"]}}]},spaceId));
  const b=projectCoreOperationCatalog({operations:[a]},spaceId).bindings["lifespace.query.task"];
  assert.throws(()=>buildCoreOperation(b,{spaceId:"spc_other",data:{}}));
  assert.throws(()=>buildCoreOperation(b,{spaceId,principalUserId:"usr_forbidden"}));
  assert.throws(()=>buildCoreOperation({...b,operationRef:"op_invalid"},{spaceId,data:{}}));
});

test("file transfer projection is identical for Native and External model origins",()=>{
  // The Core operation catalog is authoritative. The Adapter must neither
  // inspect nor derive model storage / Provider capability from origin hints.
  const read={...operation("file_model","file_read",11),requiredScopes:["resources:read"]};
  const upload=operation("file_model","file_upload",12);
  const canonical={operations:[read,upload]};
  const native={operations:canonical.operations.map(row=>({...row,origin:"native",storage:"r2"}))};
  const external={operations:canonical.operations.map(row=>({...row,origin:"external",providerKey:"example-provider"}))};
  const expected=projectCoreOperationCatalog(canonical,spaceId);
  assert.deepEqual(projectCoreOperationCatalog(native,spaceId),expected);
  assert.deepEqual(projectCoreOperationCatalog(external,spaceId),expected);
  assert.deepEqual(expected.tools.map(x=>x.name),[
    "lifespace.file_read.file_model","lifespace.file_upload.file_model",
  ]);
  for(const binding of Object.values(expected.bindings)){
    assert.equal(Object.hasOwn(binding,"origin"),false);
    assert.equal(Object.hasOwn(binding,"providerKey"),false);
    assert.equal(Object.hasOwn(binding,"storage"),false);
  }
});

test("file read projects only a Core-selected read capability",()=>{
  const row={...operation("synthetic_file","file_read",10),requiredScopes:["resources:read"]};
  const p=projectCoreOperationCatalog({operations:[row]},spaceId);
  assert.equal(p.tools[0].name,"lifespace.file_read.synthetic_file");
  assert.equal(p.tools[0].annotations.readOnlyHint,true);
  assert.equal(p.tools[0].annotations.idempotentHint,false);
  const b=p.bindings[p.tools[0].name];
  assert.deepEqual(b.requiredScopes,["resources:read"]);
  assert.throws(()=>projectCoreOperationCatalog({operations:[{...row,requiredScopes:["resources:read","resources:write"]}]},spaceId));
});


test("Native Batch is a Core schema projection and exactly one generic invocation",()=>{
  for(const op of ["batch_create","batch_update","batch_delete"]){
    const row=operation("task",op,20);row.inputSchema.properties.data={type:"object",required:["operations"],properties:{operations:{type:"array",minItems:1,maxItems:20}}};row.inputSchema.required.push("data");
    const result=projectCoreOperationCatalog({operations:[row]},spaceId),tool=result.tools[0];
    assert.equal(tool.name,"lifespace."+op+".task");assert.deepEqual(tool.inputSchema,row.inputSchema);
    assert.equal(tool.annotations.readOnlyHint,false);assert.equal(tool.annotations.destructiveHint,op!=="batch_create");
    const input={spaceId,data:{operations:[{modelKey:"task",operation:op.slice(6)}]}};
    assert.deepEqual(buildCoreOperation(result.bindings[tool.name],input).body,{arguments:input});
    assert.throws(()=>projectCoreOperationCatalog({operations:[{...row,requiredScopes:["resources:read"]}]},spaceId));
  }
});

test("opt-in Content descriptors project unchanged and forward the exact entry selector",()=>{
  const row={...operation("sample_model","content_update",51),inputSchema:{type:"object",properties:{spaceId:{type:"string",enum:[spaceId]},recordId:{type:"string"},entryId:{type:"string"},data:{type:"object"}},required:["spaceId","recordId","entryId","data"]}};
  const p=projectCoreOperationCatalog({operations:[row]},spaceId);
  const name="lifespace.content_update.sample_model";
  assert.deepEqual(p.tools[0].inputSchema,row.inputSchema);
  const args={spaceId,recordId:"rec_synthetic",entryId:"cnt_"+"a".repeat(32),data:{version:1,title:"Example"}};
  assert.deepEqual(buildCoreOperation(p.bindings[name],args).body,{arguments:args});
  assert.throws(()=>projectCoreOperationCatalog({operations:[{...row,requiredScopes:["resources:read"]}]},spaceId));
  assert.throws(()=>buildCoreOperation(p.bindings[name],{...args,entryId:"bad"}));
  assert.deepEqual(projectCoreOperationCatalog({operations:[]},spaceId).tools,[]);
});
