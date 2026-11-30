// Core's single protocol-neutral authorized operation projection.
// Never inspect model source/origin, Person Directory, Provider or storage type.
const OP_REF=/^op_[a-f0-9]{64}$/u;
const SPACE=/^spc_[A-Za-z0-9_-]+$/u;
const MODEL=/^[a-z][a-z0-9_]{1,62}$/u;
const ACTION=/^action:([a-z][a-z0-9_-]{0,62})$/u;
const SIMPLE=new Set(["query","get","create","update","delete","batch_create","batch_update","batch_delete","file_read","file_upload","content_list","content_create","content_update","content_delete","content_file_read","content_file_upload", "relation_create","relation_get","relation_query","relation_delete"]);
const TOOL=/^[A-Za-z0-9_.-]{1,128}$/u;
const MAX=224;
export function projectCoreOperationCatalog(payload,spaceId) {
  if(!SPACE.test(spaceId)||!payload||typeof payload!=="object"||Array.isArray(payload)
    ||!Array.isArray(payload.operations)||payload.operations.length>MAX)throw Error("Invalid Core operation catalog");
  const projected={tools:[],bindings:{}},refs=new Set();
  for(const row of payload.operations){
    if(!row||typeof row!=="object"||Array.isArray(row)
      ||!OP_REF.test(row.operationRef||"")||!MODEL.test(row.modelKey||"")
      ||!(SIMPLE.has(row.operation)||ACTION.test(row.operation||""))
      ||typeof row.title!=="string"||!row.title||row.title.length>160
      ||typeof row.description!=="string"||row.description.length>700
      ||!row.inputSchema||typeof row.inputSchema!=="object"||Array.isArray(row.inputSchema)
      ||row.inputSchema.type!=="object"
      ||!row.inputSchema.properties||typeof row.inputSchema.properties!=="object"
      ||!Array.isArray(row.inputSchema.properties.spaceId?.enum)
      ||row.inputSchema.properties.spaceId.enum.length!==1
      ||row.inputSchema.properties.spaceId.enum[0]!==spaceId
      ||!Array.isArray(row.inputSchema.required)
      ||!row.inputSchema.required.includes("spaceId")
      ||!Array.isArray(row.requiredScopes)
      ||(row.requiredScopes.length!==1&&row.requiredScopes.length!==2)
      ||row.requiredScopes[0]!=="resources:read"
      ||(row.requiredScopes.length===2&&row.requiredScopes[1]!=="resources:write")
      ||(["query","get","file_read","content_list","content_file_read","relation_get","relation_query"].includes(row.operation)&&row.requiredScopes.length!==1)
      ||(["create","update","delete","batch_create","batch_update","batch_delete","file_upload","content_create","content_update","content_delete","content_file_upload","relation_create","relation_delete"].includes(row.operation)&&row.requiredScopes.length!==2)
      ||refs.has(row.operationRef))throw Error("Invalid or duplicate Core operation");
    refs.add(row.operationRef);
    const action=ACTION.exec(row.operation||"");
    const name=action?"lifespace.action."+row.modelKey+"."+action[1]
      :"lifespace."+row.operation+"."+row.modelKey;
    if(!TOOL.test(name)||Object.hasOwn(projected.bindings,name))throw Error("Duplicate model operation");
    const read=row.requiredScopes.length===1;
    // Core owns the minimum OAuth Scope per semantic operation, including
    // read-authorized actions. Never infer authority from a storage kind or
    // from the current token's (possibly narrower) scopes.
    const securitySchemes=[{type:"oauth2",scopes:[...row.requiredScopes]}];
    projected.tools.push({name,title:row.title,description:row.description,
      annotations:{readOnlyHint:read&&!action,destructiveHint:["update","delete","batch_update","batch_delete","content_update","content_delete"].includes(row.operation)
        ||Boolean(action),idempotentHint:read&&!action&&!["file_read","content_file_read"].includes(row.operation),openWorldHint:false},
      securitySchemes,_meta:{securitySchemes:structuredClone(securitySchemes)},
      inputSchema:structuredClone(row.inputSchema)});
    projected.bindings[name]={kind:"core-operation",spaceId,
      modelKey:row.modelKey,operationRef:row.operationRef,
      requiredScopes:[...row.requiredScopes],...(row.operation.startsWith("content_")?{contentOperation:row.operation}:{})};
  }
  projected.tools.sort((a,b)=>a.name.localeCompare(b.name));
  return projected;
}
export function buildCoreOperation(binding,args){
  if(!binding||binding.kind!=="core-operation"
    ||!SPACE.test(binding.spaceId)||!OP_REF.test(binding.operationRef)
    ||!Array.isArray(binding.requiredScopes)
    ||binding.requiredScopes[0]!=="resources:read"
    ||(binding.requiredScopes.length!==1
      &&!(binding.requiredScopes.length===2&&binding.requiredScopes[1]==="resources:write"))
    ||!args||typeof args!=="object"||Array.isArray(args)
    ||args.spaceId!==binding.spaceId
    ||Object.keys(args).some(k=>!(binding.contentOperation?["spaceId","recordId","entryId","data"]:["spaceId","recordId","data"]).includes(k))
    ||(args.entryId!==undefined&&(typeof args.entryId!=="string"||!/^cnt_[a-f0-9]{32}$/u.test(args.entryId)))
    ||(args.recordId!==undefined&&(typeof args.recordId!=="string"||args.recordId.length>160))
    ||(args.data!==undefined&&(!args.data||typeof args.data!=="object"||Array.isArray(args.data))))
    throw Error("Invalid generic operation request");
  return {method:"POST",path:"/api/v1/spaces/"+encodeURIComponent(binding.spaceId)
    +"/_operations/"+encodeURIComponent(binding.operationRef)+"/invoke",
    body:{arguments:args}};
}
