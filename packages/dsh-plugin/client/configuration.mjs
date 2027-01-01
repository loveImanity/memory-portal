import {createElement as h,useEffect,useRef,useState} from 'react';
const configurationStyles=/*__EMBEDDED_CSS__*/'';

export const configurationLocales={
 en:{
  configRuntimeFailed:"The memory runtime failed. Saved configuration does not mean it is ready.",configRuntimeWaiting:"The runtime is waiting for DSH dependencies. You can still edit configuration.",configCommitFailed:"Credential saved. The connection test failed; the credential was not rolled back.",configCommitCancelled:"Credential saved. The connection test was cancelled; the credential was not rolled back.",configDirConfirmation:"Check and explicitly confirm the target directory again.",
  configUsername:"Username",configAccessToken:"Team access token",configTokenSave:"Save access token",configTokenReplace:"Replace access token",configTokenSet:"Team access token configured",configTokenMissing:"No team access token configured",configTokenRefresh:"Check team credentials",
  configErrInvalidEnv:'The team token environment value must have no surrounding whitespace. Correct it securely and restart Desktop.',
  configSummary:'Workspace policies, remote access and personal memory storage.',
  configIdentity:'Local storage',configWorkspace:'Workspaces',configBehavior:'Behavior',configLoading:'Reading saved configuration…',configRetry:'Retry',configRefresh:'Refresh status',configSaving:'Saving…',configChecking:'Checking saved configuration…',configReadonly:'Read only · configuration editor unavailable',configProjectionReadonly:'Read only · existing configuration needs review',configErrProjection:'This page cannot safely represent the complete saved configuration. Editing is disabled to avoid losing existing values.',configUnavailable:'Configuration is unavailable. Enable the plugin row and check its activation state, then retry.',
  configDataDir:'Private data directory',configIdentityHelp:'Memory is isolated by workspace ID. The library uses the .memory-portal-learning-04 subdirectory.',configDefaultDir:'Default directory',configActiveDir:'Saved directory',configUseCustom:'Use a custom directory',configRestoreDefault:'Restore default directory',configCheckDir:'Checking directory…',configDirChange:'Confirm directory change',configDirCancel:'Cancel directory change',configDirHelp:'Switching directories selects a different library. Memory Portal will not automatically migrate, merge, or delete old data.',configErrLegacy:'This directory uses an old library format that Memory Portal cannot open. Choose a different directory. The old files have not changed.',configErrDir:'The directory could not be checked. Check that it is an accessible absolute path.',
  configNoWorkspaces:'No DSH workspaces yet. Add a workspace in DSH, then refresh this page.',
  configProjectId:'Remote project ID',configProjectHint:'Chinese project IDs are supported. Use the same ID as your teammates.',configAutoDistill:'Auto distill',configAutoHint:'Extract eligible memories from completed conversations.',configContribute:'Contribute remotely',configContributeHint:'By enabling this, you agree to use Agent conversations in this workspace for remote memory extraction and sharing. Extraction may use conversations from before activation, which may contain personal information. Extracted team memories and evidence excerpts are uploaded to the remote service and visible to authorized members.',configNoProject:'No remote project · local only',configNoEndpoint:'No remote connection · local only',configSavedAddress:'Save the address to test the project',configReadOnlyRemote:'Remote contribution off · reading remains available',configRemoteReady:'Remote contribution enabled',configNeedsAccess:'Remote access not confirmed',
  configEndpoint:'Team endpoint',configTest:'Test connection',configTesting:'Testing…',configLatency:'ms',configStale:'Project or endpoint changed · test again',configProbeSuccess:'Connected',
  configHistory:'History distillation',configHistoryHelp:'Show history coverage, manual selection, and bulk distillation.',configOriginal:'Allow original-source model access',configOriginalHelp:'Explicit permission for authorized, caller-owned historical text to enter the current model context.',configExtractionTitle:'Extraction model',configExtractionHelp:'Manual, batch, and idle extraction use the same route. Authorized original text and candidate memory may be sent to this model. Provider credentials are managed by DSH.',configModelFollow:'Follow DSH model (review session, then DSH default)',configModelsLoad:'Load model catalog',configModelsLoading:'Loading model catalog…',configModelsUnavailable:'The model catalog is unavailable. Check the DSH model configuration and refresh.',configModelEffective:'Effective extraction route',configModelsPartial:'Some providers could not list their models.',
  configSemanticPersonal:'Semantic personal retrieval',configSemanticTeam:'Semantic team retrieval',configSemanticThreshold:'Similarity threshold',configSemanticThresholdHelp:'Cosine threshold in [-1,1]; default 0.74. Lower matches more, higher matches fewer.',configSemanticHelp:'Queries are embedded locally. Team semantic search sends vectors only. Disabling it sends search text to the team server. Both domains are on by default.',configDiscardQuestion:'Discard your draft and reload the current saved configuration?',configDiscard:'Discard draft and reload',configKeep:'Keep editing',
  configErrForbidden:'Only the local Host owner may read or change this configuration.',configErrConflict:'Configuration changed elsewhere. Reload the saved configuration before trying again.',configErrOverride:'A higher-priority home patch or command-line layer overrides this configuration. Nothing was saved.',configErrEditor:'The configuration editor is unavailable.',configErrInvalid:'Some configuration values are invalid. Review the entries.',configErrMissingEnv:'The environment variable is missing from the Desktop process. Set it securely and fully restart Desktop.',configErrPrincipal:'The token identifies a different team principal. Check the assigned identity.',configErrAborted:'The request was cancelled or timed out. Try again.',configErrConnection:'The team service could not be reached or rejected the request. Check the HTTPS address and access token.',configErrSave:'Saving failed. Reload the saved configuration to check before retrying.',configErrUnknown:'Save not confirmed. The reread did not match the draft or could not complete. Do not retry blindly.',configErrGeneric:'This operation could not complete. Check plugin availability and try again.',configProbeResult:'Connection test result',
 },
 zh:{
  configRuntimeFailed:"记忆运行时启动失败。保存配置不代表运行时已就绪。",configRuntimeWaiting:"运行时正在等待 DSH 依赖，仍可编辑配置。",configCommitFailed:"访问凭证已保存。连接测试失败，凭证未被回滚。",configCommitCancelled:"访问凭证已保存。连接测试已取消，凭证未被回滚。",configDirConfirmation:"请重新检查并明确确认目标目录。",
  configUsername:"用户名",configAccessToken:"团队访问凭证",configTokenSave:"保存访问凭证",configTokenReplace:"替换访问凭证",configTokenSet:"团队访问凭证已配置",configTokenMissing:"未配置团队访问凭证",configTokenRefresh:"检查团队访问凭证",
  configErrInvalidEnv:'团队令牌环境变量的值首尾不能有空白。请安全修正后重新启动 Desktop。',
  configSummary:'工作空间配置、远程访问和个人记忆存储。',
  configIdentity:'本机存储',configWorkspace:'工作空间',configBehavior:'行为设置',configLoading:'正在读取已保存配置…',configRetry:'重试',configRefresh:'刷新状态',configSaving:'正在保存…',configChecking:'正在核对已保存配置…',configReadonly:'只读 · 配置编辑器不可用',configProjectionReadonly:'只读 · 现有配置需要检查',configErrProjection:'本页无法安全、完整地表示已保存配置，已停用编辑以免丢失现有值。',configUnavailable:'配置暂不可用。请启用插件条目并核对其激活状态，然后重试。',
  configDataDir:'私有数据目录',configIdentityHelp:'按工作区 ID 隔离记忆，使用 .memory-portal-learning-04 子目录。',configDefaultDir:'默认目录',configActiveDir:'已保存的目录',configUseCustom:'使用自定义目录',configRestoreDefault:'恢复默认目录',configCheckDir:'正在检查目录…',configDirChange:'确认切换目录',configDirCancel:'取消切换目录',configDirHelp:'切换目录会选用另一份库；不会自动迁移、合并或删除旧数据。',configErrLegacy:'该目录包含不兼容的旧格式库。请选择其他目录；旧文件未被修改。',configErrDir:'无法检查该目录。请填写可访问的绝对路径。',
  configNoWorkspaces:'还没有 DSH 工作空间。请先在 DSH 中添加工作空间，再刷新此页。',
  configProjectId:'远程项目 ID',configProjectHint:'支持中文，可与同事填写同一个项目 ID 来共享记忆。',configAutoDistill:'自动提炼',configAutoHint:'从已完成的对话中提炼符合条件的记忆。',configContribute:'贡献到远程',configContributeHint:'开启即表示你同意将此工作区的 Agent 对话信息用于远程记忆提炼和共享。提炼时可能使用开启前的历史对话，其中可能包含个人信息。提炼出的团队记忆及证据摘录会上传到远程服务，对有权限的成员可见。',configNoProject:'未设置远程项目 · 仅本地',configNoEndpoint:'未配置远程连接 · 仅本地',configSavedAddress:'保存地址后可测试项目',configReadOnlyRemote:'已关闭远程贡献 · 仍可读取',configRemoteReady:'已开启远程贡献',configNeedsAccess:'远程访问尚未确认',
  configEndpoint:'团队端点',configTest:'测试连接',configTesting:'正在测试…',configLatency:'毫秒',configStale:'项目或端点已更改 · 请重新测试',configProbeSuccess:'已连接',
  configHistory:'历史提炼',configHistoryHelp:'显示历史覆盖范围，支持手动选择和批量提炼。',configOriginal:'允许来源原文进入当前模型',configOriginalHelp:'显式许可：本人获准的历史原文可进入当前模型上下文。',configExtractionTitle:'提炼模型',configExtractionHelp:'手动、批量和空闲提炼共用路由。获准的原文和候选记忆可能发送到该模型。供应商凭据由 DSH 管理。',configModelFollow:'跟随 DSH 模型（优先提炼会话，其次 DSH 默认）',configModelsLoad:'读取模型目录',configModelsLoading:'正在读取模型目录…',configModelsUnavailable:'模型目录不可用。请检查 DSH 模型配置后刷新。',configModelEffective:'生效的提炼路由',configModelsPartial:'部分供应商无法列出模型。',
  configSemanticPersonal:'个人语义检索',configSemanticTeam:'团队语义检索',configSemanticThreshold:'相似度阈值',configSemanticThresholdHelp:'余弦阈值，范围 [-1,1]，默认 0.74；越低匹配越多，越高越严格。',configSemanticHelp:'查询在本机向量化。团队语义检索只发送向量；关闭后，团队搜索会将查询原文发给团队服务。两个域默认开启。',configDiscardQuestion:'要放弃草稿并重新读取已保存配置吗？',configDiscard:'放弃草稿并重新读取',configKeep:'继续编辑',
  configErrForbidden:'仅本机 Host owner 可以读取或修改配置。',configErrConflict:'配置已在其他位置变更。请重新读取已保存配置后重试。',configErrOverride:'更高优先级的 home patch 或命令行层覆盖了此配置，本次未保存。',configErrEditor:'配置编辑器不可用。',configErrInvalid:'配置中有无效值，请检查输入。',configErrMissingEnv:'当前 Desktop 进程缺少该环境变量，请安全设置后完全重启 Desktop。',configErrPrincipal:'令牌对应其他团队成员，请核对分配的身份。',configErrAborted:'请求已取消或超时。请重试。',configErrConnection:'无法连接团队服务或请求被拒绝。请检查 HTTPS 地址及访问凭证。',configErrSave:'保存失败。重试前请重新读取并核对已保存配置。',configErrUnknown:'保存尚未确认：重新读取与草稿不一致，或核对未完成。请勿盲目重试。',configErrGeneric:'操作未完成。请核对插件状态后重试。',configProbeResult:'连接测试结果',
 }
};

const nativeSession=list=>Object.values(list?.byId??{}).find(row=>(row.retainedBy?.mainView??0)>0)?.id;
const extractionContextDefaults={previousTurns:5,maxTokens:4096};
const extractionContextBounds={previousTurns:[0,20],maxTokens:[0,32768]};
const numericReview={maxIterations:['configMaxIterations',1],maxToolCalls:['configMaxToolCalls',1],timeoutSeconds:['configTimeoutSeconds',1],idleMs:['configIdle',1000],minIntervalMs:['configInterval',1000],fallbackMs:['configFallback',1000],dialogTokens:['configDialog',1],lookbackTurns:['configLookback',1],batchTurns:['configBatch',1],maxContextChars:['configContext',1,'configContextHelp'],maxTokens:['configTokens',1,'configTokensHelp']};
const numericExtractionContext={previousTurns:['configContextTurns','configContextTurnsHelp'],maxTokens:['configContextTokens','configContextTokensHelp']};
const tokenValid=value=>/^[A-Za-z0-9._~-]{20,256}$/u.test(value);
function parseNumber(value,scale){
 if(!(scale===1000?/^\d+(?:\.\d{1,3})?$/:/^\d+$/).test(value))return value;
 const [whole,fraction='']=value.split('.');
 const number=Number(whole)*scale+(scale===1000?Number(fraction.padEnd(3,'0')):0);
 return Number.isSafeInteger(number)?number:value;
}

for(const [key,zh,en] of [
 ['configAnonymous','已连接 · 免凭证访问。能访问此服务的程序均可读写团队项目。','Connected · No credential required. Anyone who can reach this service can read and write team projects.'],
 ['configAccessRefresh','重新检查连接','Recheck connection'],['configExisting','已有项目','Existing project'],['configPickProject','选择已有项目，或直接输入 ID','Choose an existing project or type an ID'],
 ['configProjectsLoading','正在读取远程项目…','Loading remote projects…'],['configProjectsFailed','无法获取项目列表，可手动输入项目 ID。','Project list unavailable. Enter a project ID manually.'],
 ['configProjectsEmpty','暂无已有项目，手动输入 ID 即可。','No projects yet. Enter an ID manually.'],['configProjectsRefresh','刷新项目列表','Refresh projects'],
 ['configProjectsPartial','仅显示前 500 个项目，其他项目可手动输入。','Showing up to 500 projects. Enter other IDs manually.'],['configProjectsReady','从已有项目选择，或填写新的项目 ID。','Select a remote project or enter a new project ID.'],
 ['configEnabled','启用 Memory Portal','Enable Memory Portal'],
 ['configTitle','记忆设置','Memory settings'],['configGeneral','常用设置','General'],['configRemote','团队连接','Team connection'],['configPrivacy','存储与隐私','Storage & privacy'],
 ['configAuto','更改会自动保存','Changes save automatically'],['configSaved','已自动保存','Saved automatically'],['configWaiting','等待保存…','Pending changes…'],['configPending','有待确认的修改','Confirmation needed'],['configFix','有输入需要修正','Check highlighted fields'],['configBlocked','未保存','Not saved'],
 ['configActive','运行中','Running'],['configOff','已停用','Memory is disabled'],['configStarting','等待启动','Waiting'],['configStopped','启动失败','Startup failed'],['configCheckingRuntime','状态待核实','Status unconfirmed'],
 ['configRuntimeUnconfirmed','运行状态尚未确认，请刷新状态。','Runtime status is not confirmed. Refresh to check.'],['configRuntimeDisabled','停用时仍可配置，不会删除已有记忆。','You can still change settings. Existing memories are retained.'],
 ['configConfirmServerFirst','请先在「团队连接」确认或取消服务器修改。','Confirm or cancel the server change under Team connection first.'],
 ['configReviewGroup','自动提炼设置','Automatic extraction settings'],['configModelGroup','提炼模型设置','Extraction model settings'],
 ['configTiming','时间与提炼限制','Timing & extraction limits'],['configPermissions','写入与历史','Writing & history'],['configPauseWrite','已禁止写入，自动提炼暂停。','Automatic review is paused because writes are off.'],['configPauseConfirm','写入需要确认，自动提炼暂停。','Automatic review is paused because writes require confirmation.'],
 ['configSearch','搜索工作空间','Search workspaces'],['configSearchHint','按名称或 ID搜索','Search by name or ID'],['configNoMatch','没有匹配的工作空间。','No matching workspaces.'],['configClear','清除搜索','Clear search'],
 ['configAutoOn','自动提炼开','Auto on'],['configAutoOff','自动提炼关','Auto off'],['configWorkspaceHelp','每个工作空间单独设置。未绑定项目时，记忆只保存在个人库。','Manage each workspace separately. Unbound workspaces use only your personal library.'],
 ['configTeamHelp','仅使用个人记忆时无需设置。团队地址以 /v4 结尾，远程服务需使用 HTTPS。','Optional for personal use. Use an HTTPS address ending in /v4 for remote services.'],
 ['configSyncNotice','可共享记忆在写入时同步、读取发现缺失时异步补传。切换开关或团队地址不会上传记忆。','Shareable memories sync on write and backfill asynchronously when missing on read. Toggling settings or changing the team endpoint does not upload memories.'],
 ['configServerApply','确认服务器','Confirm server'],['configProjectApply','确认项目','Confirm project'],['configCancel','取消','Cancel'],
 ['configServerWarning','更换服务器会影响所有工作空间。确认后再检查访问凭证。','Changing the server affects all workspaces. Check access after confirming.'],['configProjectWarning','确认后使用新项目。若已开启远程贡献，符合条件的记忆可共享到该项目。','This changes the target project. Eligible memories may be shared there when remote contribution is on.'],
 ['configPendingTarget','目标待确认','Pending confirmation'],['configClearTarget','移除绑定','Remove binding'],['configBadEndpoint','请输入完整的 HTTPS 地址，不含账户、查询参数或片段。团队地址必须以 /v4 结尾。','Use a complete HTTPS URL without user info, query or fragment. Team URLs must end in /v4.'],
 ['configBadProject','项目名限 128 个字符，可用中文、字母、数字、点、横线或下划线。','Use up to 128 letters, numbers, dots, dashes or underscores.'],['configBadPath','请输入工作区 ID，每行一条，最多 128 条。','Use workspace IDs, one per line, up to 128.'],['configBadName','请检查内容和首尾空格。','Check this value and remove surrounding whitespace.'],
 ['configPrivacyHint','所有工作空间共用本机个人库。只有你明确允许的内容才可供模型使用。','All workspaces use the same local library. Review what may be sent to models.'],['configRetrieval','语义检索','Semantic retrieval'],['configAccess','原文与排除范围','Source access & exclusions'],
 ['configStorageHint','切换目录不会迁移或删除已有记忆。','Switching libraries does not move or delete existing memories.'],['configDisabledProbe','请先启用 Memory Portal，再测试连接。','Enable Memory Portal before testing connectivity.'],
 ['configReload','重新读取配置','Reload settings'],['configTokenPending','凭证待提交','Token pending'],['configRetryEdit','请修正后再试，或重新读取配置。','Correct this value or reload settings.'],['configReviewHelp','提炼需要写入权限和工作空间授权。明确要求记忆或活动达标时优先处理，低活动时延后处理。','Review requires write permission and workspace approval. Explicit requests or sufficient activity trigger earlier review; quieter conversations wait longer.'],
 ['configRegistrationDisabled','当前已关闭自动注册，请联系team-server管理员获取访问凭证','Automatic registration is disabled. Ask your team server administrator for an access token.'],
 ['configActiveLearning','主动学习','Active learning'],
 ['configActiveLearningHelp','允许前台 Agent 在当前轮次写入和补充记忆。关闭后立即撤销前台写入授权，不影响读取、手动提炼或已提交记忆的同步。','Allow the foreground Agent to record and update memories during the active turn. Turning this off immediately revokes foreground write grants without affecting recall, manual review, or syncing of already-committed memories.'],
 ['configAutoReview','自动空闲提炼','Automatic idle review'],
 ['configAutoReviewHelp','空闲时提炼符合条件的已完成轮次，不影响手动历史提炼或召回。','Review eligible completed turns while idle. This does not control manual history distillation or recall.'],
 ['configMaxIterations','最大循环轮数','Max iterations'],['configMaxToolCalls','最大工具调用数','Max tool calls'],['configTimeoutSeconds','单次提炼超时（秒）','Review timeout (seconds)'],
 ['configIdle','空闲等待（秒）','Idle delay (seconds)'],['configInterval','最小间隔（秒）','Minimum interval (seconds)'],
 ['configFallback','低活动兜底（秒）','Low activity fallback (seconds)'],['configDialog','对话令牌预算','Dialogue token budget'],['configLookback','回看轮次','Lookback turns'],['configBatch','单批待审轮次','Turns per batch'],
 ['configContext','最大上下文字符数','Maximum context characters'],['configContextHelp','每批对话最多 32,000 字符。','Dialogue is capped at 32,000 characters per batch.'],
 ['configTokens','最大提炼输出令牌数','Maximum extraction output tokens'],['configTokensHelp','适用于手动、批量和自动提炼的每次请求，不是整轮累计预算。','Per extraction request: manual, bulk and automatic. Not a turn-wide budget.'],
 ['configWatermark','持久化尝试水位','Persist attempt watermark'],['configWatermarkHelp','旧版兼容选项，不影响新提炼的冷却、恢复或历史进度。','Legacy setting. It does not control incremental cooldown, recovery or history progress.'],
 ['configAgentTeams','Agent Teams 提炼模式','Review with Agent Teams'],['configAgentPause','暂停','Pause'],['configAgentScoped','按范围','Scoped'],['configAgentHelp','按范围提炼仍校验父会话、工作空间和共享权限。','Scoped review still enforces parent, workspace and sharing permissions.'],
 ['configWrite','允许记忆写入','Allow memory writes'],['configWriteHelp','关闭后禁止记忆写入，仍可召回。','When off, recall remains available but all memory writes are blocked.'],
 ['configConfirm','写入须经所有者确认','Require owner confirmation for writes'],['configConfirmHelp','暂停自动提炼；手动管理和历史提炼始终需要确认。','Pauses automatic review. Management and history always need explicit confirmation.'],
 ['configExcluded','排除工作空间 ID','Excluded workspace IDs'],['configExcludedHelp','每行一个工作区 ID，最多 128 个；排除其 Agent 召回、自动提炼和历史写入。','One workspace ID per line, up to 128. Agent recall, automatic review and history writes are refused for these IDs.'],
 ['configBoundsMissing','提炼边界不可用；请刷新配置后再编辑。','Review bounds are unavailable. Refresh settings before editing limits.'],['configInvalidNumber','请在显示的范围内按规定精度输入。','Use a value in the displayed range with the specified precision.'],
 ['configTokenInvalid','请输入不含空格的 20–256 字符团队访问凭证。','Use a 20–256 character team access token with no spaces.'],
 ['configRouteFixed','固定选择','Fixed selection'],['configRouteSession','提炼会话模型','Review session model'],['configRouteDefault','DSH 默认模型','DSH default'],
 ['configModelUnusable','生效的提炼模型不可用；在路由有效前无法提炼。','The effective extraction model is unavailable. Extraction requires a valid route.'],
]){configurationLocales.zh[key]=zh;configurationLocales.en[key]=en;}
for(const [key,zh,en] of [
 ['configExtractionContext','高级提炼配置','Advanced extraction'],
 ['configExtractionContextHelp','发送当前轮时附带最近的对话消息以消解指代；只有当前轮来源可作为记忆证据。','Resolve references by sending recent conversation messages with the current turn. Only current-turn sources can become memory evidence.'],
 ['configContextTurns','前序对话轮数','Previous conversation turns'],
 ['configContextTurnsHelp','0 表示关闭前序上下文；默认 5 轮。','0 disables prior-turn context. Default: 5 turns.'],
 ['configContextTokens','上下文令牌预算','Context token budget'],
 ['configContextTokensHelp','仅对前序消息做保守估算；0 表示关闭；默认 4096。','Conservative estimate for prior messages only; 0 disables. Default: 4,096 tokens.'],
]){configurationLocales.zh[key]=zh;configurationLocales.en[key]=en;}
const own=(value,key)=>Object.hasOwn(value??{},key);
const projectName=value=>value?.trim().normalize('NFC')??'';
const workspaceDraft=(value,key)=>own(value?.workspaces,key)?value.workspaces[key]:{};
const absolute=path=>typeof path==='string'&&/^(?:[A-Za-z]:[\\/]|\/|\\\\)/u.test(path);
const copy=value=>JSON.parse(JSON.stringify(value));
const plain=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
const stable=value=>JSON.stringify(function order(v){return Array.isArray(v)?v.map(order):plain(v)?Object.fromEntries(Object.keys(v).sort().map(k=>[k,order(v[k])])):v;}(value));
const errorKey=code=>({forbidden:'configErrForbidden',disabled:'configDisabledProbe',data_dir_confirmation_required:'configDirConfirmation',team_credentials_unavailable:'configErrConnection',config_conflict:'configErrConflict',config_overridden:'configErrOverride',editor_unavailable:'configErrEditor',invalid_request:'configErrInvalid',invalid_configuration:'configErrInvalid',environment_missing:'configErrMissingEnv',environment_invalid:'configErrInvalidEnv',principal_changed:'configErrPrincipal',request_aborted:'configErrAborted',unauthorized:'configErrConnection',team_forbidden:'configErrConnection',connection_failed:'configErrConnection',transport_unknown:'configErrConnection',invalid_response:'configErrConnection',too_large:'configErrConnection',response_too_large:'configErrConnection',configuration_projection_incomplete:'configErrProjection',legacy_local_library_unsupported:'configErrLegacy',incompatible_library:'configErrLegacy',data_dir_unavailable:'configErrDir',model_catalog_unavailable:'configModelsUnavailable',save_failed:'configErrSave',save_unknown:'configErrUnknown'})[code]??'configErrGeneric';

const connectionErrorKey=code=>code==='forbidden'?'configErrConnection':errorKey(code);

// Each edit owns a single leaf. Never submit the rendered draft wholesale:
// it can include incomplete input and unconfirmed destinations.
const editId=path=>JSON.stringify(path);
function applyEdits(base,items,normalized=false){
 const config=copy(base);
 for(const item of items){
  const path=item.path,last=path.at(-1),value=normalized?item.value:item.raw;
  let row=config;
  for(const part of path.slice(0,-1)){
   if(!own(row,part))Object.defineProperty(row,part,{value:{},enumerable:true,writable:true,configurable:true});
   row=row[part];
  }
  if(value===undefined)delete row[last];else row[last]=value;
 }
 return config;
}
function addressValid(value,team){
 if(!value)return team;
 try{
  const url=new URL(value);
  return !url.username&&!url.password&&!url.hash&&!url.search&&(!team||url.pathname==='/v4')&&
   (url.protocol==='https:'||(team&&url.protocol==='http:'&&['127.0.0.1','[::1]'].includes(url.hostname)));
 }catch{return false;}
}
function validateInput(path,raw,boot){
 const [group,key]=path;
 if(group==='review'&&own(numericReview,key)){
  const range=boot.reviewBounds?.[key],value=parseNumber(raw,numericReview[key][1]);
  return {value,issue:!range||!Number.isSafeInteger(value)||value<range[0]||value>range[1]?'configInvalidNumber':null};
 }
 if(group==='extractionContext'&&own(numericExtractionContext,key)){
  const range=boot.extractionContextBounds?.[key]??extractionContextBounds[key],value=parseNumber(raw,1);
  return {value,issue:!Array.isArray(range)||!Number.isSafeInteger(value)||value<range[0]||value>range[1]?'configInvalidNumber':null};
 }
 if(group==='excludedWorkspaces'){
  const value=raw.filter(Boolean);
  return {value,issue:value.length>128||value.some(p=>!/^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,127}$/u.test(p)||/[\u0000-\u001f]/u.test(p))?'configBadPath':null};
 }
 if(group==='workspaces'&&path[2]==='projectId'){
  const value=projectName(raw)||undefined;
  return {value,issue:value&&([...value].length>128||!/^[\p{L}\p{N}\p{M}_.-]+$/u.test(value)||!/[\p{L}\p{N}_.-]/u.test(value)||(value.startsWith('.mbu1-')&&!/^\.mbu1-[0-9a-f]{64}$/.test(value)))?'configBadProject':null};
 }
 if(group==='teamEndpoint'){
  const value=raw?.trim()||undefined;
  return {value,issue:addressValid(value,true)?null:'configBadEndpoint'};
 }
 if(group==='semanticRetrieval'&&key==='threshold'){
  const value=raw===''?undefined:Number(raw);
  return {value,issue:value===undefined||!Number.isFinite(value)||value<-1||value>1?'configInvalidNumber':null};
 }
 if(group==='username')return {value:raw||undefined,issue:raw&&(raw!==raw.trim()||/[\p{Cc}\p{Cf}]/u.test(raw))?'configBadName':null};
 return {value:raw};
}

export function createConfigurationPage(){
 return function ConfigurationPage({view='page',t,rpc,sessionId:explicitSessionId,useSessions,onSaved,active=true}){
  const selected=useSessions?.(nativeSession),sessionId=explicitSessionId??selected;
  const tx=key=>t?.(key)??configurationLocales.en[key]??key;
  const [boot,setBoot]=useState(null),[draft,setDraft]=useState(null),[loading,setLoading]=useState(view==='page');
  const [group,setGroup]=useState('general'),[query,setQuery]=useState(''),[discard,setDiscard]=useState(false);
  const [error,setError]=useState(''),[notice,setNotice]=useState(''),[saving,setSaving]=useState(false),[checking,setChecking]=useState(false),[probes,setProbes]=useState({});
  const [dirCheck,setDirCheck]=useState(null),[catalog,setCatalog]=useState(null),[catalogLoading,setCatalogLoading]=useState(false),[catalogError,setCatalogError]=useState('');
  const [access,setAccess]=useState(null),[tokenDraft,setTokenDraft]=useState(''),[replaceToken,setReplaceToken]=useState(false);
  const credentialController=useRef(null),mounted=useRef(false),draftRef=useRef(null),bootRef=useRef(null),generation=useRef(0),pending=useRef(new Map()),loadController=useRef(null),modelController=useRef(null),rpcRef=useRef(rpc);
  const edits=useRef(new Map()),flight=useRef(null),blocked=useRef(''),timers=useRef(new Map()),composing=useRef(new Set()),statusRead=useRef(null),top=useRef(null);
  rpcRef.current=rpc;
  const customDir=draft?.dataDir,savedCustomDir=boot?.config.dataDir,revision=boot?.revision;
  const changedDir=customDir!==savedCustomDir;
  const dirResult=!changedDir?{dataDir:boot?.effectiveDataDir,code:boot?.storageIssue}:
   customDir!==undefined&&!absolute(customDir)?{code:'invalid_configuration'}:
   dirCheck?.revision===revision&&dirCheck?.path===customDir?dirCheck:null;
  function invalidate(){generation.current++;for(const controller of pending.current.values())controller.abort();pending.current.clear();setProbes(old=>Object.fromEntries(Object.entries(old).map(([key,value])=>[key,{...value,status:'stale'}])));}
  function stopTimers(){for(const timer of timers.current.values())clearTimeout(timer);timers.current.clear();composing.current.clear();}
  function projectDraft(){
   const next=applyEdits(bootRef.current.config,edits.current.values());draftRef.current=next;setDraft(next);
  }
  function updateBoot(value){bootRef.current=value;setBoot(value);projectDraft();}
  function withdraw(){
   stopTimers();edits.current.clear();invalidate();credentialController.current?.abort();modelController.current?.abort();
   bootRef.current=null;draftRef.current=null;setBoot(null);setDraft(null);setTokenDraft('');setAccess(null);setCatalog(null);setQuery('');setError('forbidden');
  }
  async function load(){
   if(flight.current)return;
   statusRead.current?.abort();loadController.current?.abort();const controller=new AbortController();loadController.current=controller;setLoading(true);
   try{
    const result=await rpcRef.current('bootstrap',{},controller.signal);if(!mounted.current||controller.signal.aborted)return;
    if(result?.ok&&plain(result.value?.config)&&typeof result.value.revision==='string'){
     invalidate();stopTimers();edits.current.clear();blocked.current='';setDiscard(false);setNotice('');setError('');setProbes({});setDirCheck(null);setTokenDraft('');setReplaceToken(false);updateBoot(result.value);
    }else if(result?.error?.code==='forbidden')withdraw();else setError(result?.error?.code??'configuration_unavailable');
   }catch{if(mounted.current&&!controller.signal.aborted)setError('configuration_unavailable');}
   finally{if(mounted.current&&!controller.signal.aborted){setLoading(false);loadController.current=null;}}
  }
  useEffect(()=>{mounted.current=true;if(view==='page')void load();return()=>{
   mounted.current=false;stopTimers();statusRead.current?.abort();loadController.current?.abort();modelController.current?.abort();for(const controller of pending.current.values())controller.abort();pending.current.clear();generation.current++;
  };},[view]);
  useEffect(()=>{
   if(!revision||!changedDir||(customDir!==undefined&&!absolute(customDir)))return;
   const controller=new AbortController();setDirCheck(null);
   (async()=>{
    try{
     const result=await rpcRef.current('check-data-dir',customDir===undefined?{}:{dataDir:customDir},controller.signal);
     if(!controller.signal.aborted)setDirCheck({revision,path:customDir,...(result?.ok&&typeof result.value?.dataDir==='string'?{dataDir:result.value.dataDir}:{code:result?.error?.code??'data_dir_unavailable'})});
    }catch{if(!controller.signal.aborted)setDirCheck({revision,path:customDir,code:'data_dir_unavailable'});}
   })();
   return()=>controller.abort();
  },[revision,customDir,changedDir]);
  async function teamAccess(operation='team-access',token){
   const endpoint=bootRef.current?.config?.teamEndpoint;if(!endpoint)return;
   credentialController.current?.abort();const controller=new AbortController();credentialController.current=controller;
   setAccess({endpoint,busy:true});if(token!==undefined){setTokenDraft('');setReplaceToken(false);}
   try{
    const result=await rpcRef.current(operation,token===undefined?{}:{token},controller.signal);
    if(mounted.current&&!controller.signal.aborted&&bootRef.current?.config?.teamEndpoint===endpoint)
     setAccess({endpoint,configured:result?.ok&&result.value?.configured===true,anonymous:result?.ok&&result.value?.anonymous===true,...(!result?.ok&&{error:result?.error?.code??'connection_failed'})});
   }catch{if(mounted.current&&!controller.signal.aborted)setAccess({endpoint,error:'connection_failed'});}
  }
  const savedEndpoint=boot?.config?.teamEndpoint;
  useEffect(()=>{setTokenDraft('');setReplaceToken(false);setAccess(null);if(savedEndpoint)void teamAccess();return()=>credentialController.current?.abort();},[savedEndpoint,boot?.config?.enabled]);
  const [projects,setProjects]=useState(null),[refreshProjects,setRefreshProjects]=useState(0);
  const projectAccess=active&&group==='workspace'&&boot?.config.enabled===true&&savedEndpoint&&draft?.teamEndpoint===savedEndpoint&&access?.endpoint===savedEndpoint&&access.configured?access:null;
  useEffect(()=>{
   setProjects(null);if(!projectAccess)return;
   const controller=new AbortController();
   (async()=>{
    try{
     const result=await rpcRef.current('team-projects',{},controller.signal);
     if(controller.signal.aborted)return;
     const rows=result?.value?.projects;
     if(!result?.ok||!Array.isArray(rows)||rows.length>500||!rows.every(name=>typeof name==='string'&&name.length>0&&name.length<=256))throw Error('invalid_response');
     setProjects({access:projectAccess,rows:[...new Set(rows)],truncated:result.value.truncated===true});
    }catch{if(!controller.signal.aborted)setProjects({access:projectAccess,error:true,rows:[]});}
   })();
   return()=>controller.abort();
  },[projectAccess,refreshProjects]);
  async function loadCatalog(){
   modelController.current?.abort();const controller=new AbortController();modelController.current=controller;setCatalog(null);setCatalogLoading(true);setCatalogError('');
   try{
    const result=await rpcRef.current('models',sessionId?{sessionId}:{},controller.signal);
    if(controller.signal.aborted||!mounted.current)return;
    if(result?.ok&&Array.isArray(result.value?.groups))setCatalog({value:result.value,sessionId,revision});else setCatalogError(result?.error?.code??'model_catalog_unavailable');
   }catch{if(!controller.signal.aborted&&mounted.current)setCatalogError('model_catalog_unavailable');}
   finally{if(!controller.signal.aborted&&mounted.current)setCatalogLoading(false);}
  }
  useEffect(()=>{
   if(view!=='page'||!active||!revision)return;
   void loadCatalog();return()=>modelController.current?.abort();
  },[view,active,revision,sessionId]);
  async function probe(key){
   const endpoint=bootRef.current?.config.teamEndpoint,projectId=projectName(workspaceDraft(draftRef.current,key).projectId);
   if(!projectId||saving||!bootRef.current?.canSave||bootRef.current.config.enabled!==true||!endpoint||draftRef.current.teamEndpoint!==endpoint||pending.current.has(key))return;
   pending.current.get(key)?.abort();const controller=new AbortController(),ticket=generation.current;
   pending.current.set(key,controller);setProbes(old=>({...old,[key]:{status:'testing'}}));
   const current=()=>mounted.current&&!controller.signal.aborted&&ticket===generation.current&&pending.current.get(key)===controller;
   try{
    const result=await rpcRef.current('test-team',{workspaceId:key,projectId},controller.signal);
    if(!current())return;
    if(result?.ok&&result.value?.configured===true&&Number.isFinite(result.value?.latencyMs)){
     setProbes(old=>({...old,[key]:{status:'success',value:result.value}}));
     }else{
      const credentialCommitted=result?.ok===false&&result.error?.details?.credentialCommitted===true;
      if(credentialCommitted){credentialController.current?.abort();setAccess({endpoint,configured:true});}
      setProbes(old=>({...old,[key]:{status:'error',code:result?.error?.code??'invalid_response',credentialCommitted}}));
     }
   }catch{if(current())setProbes(old=>({...old,[key]:{status:'error',code:'connection_failed'}}));}
   finally{if(pending.current.get(key)===controller)pending.current.delete(key);}
  }
  const canEdit=()=>mounted.current&&!loadController.current&&bootRef.current?.canSave===true&&!bootRef.current.issues?.includes('configuration_projection_incomplete');
  function cancelTimer(id){clearTimeout(timers.current.get(id));timers.current.delete(id);}
  function prepare(path,raw,mode){
   if(!canEdit()||blocked.current)return;
   const id=editId(path);cancelTimer(id);
   if(path[0]==='teamEndpoint'){invalidate();setTokenDraft('');setReplaceToken(false);}
   if(path[2]==='projectId'){
    const key=path[1];pending.current.get(key)?.abort();pending.current.delete(key);
    setProbes(old=>own(old,key)?{...old,[key]:{status:'stale'}}:old);
   }
   const saved=path.reduce((o,k)=>o?.[k],bootRef.current.config);
   if(!flight.current?.has(id)&&stable(saved)===stable(raw))edits.current.delete(id);
   else edits.current.set(id,{path,raw,...validateInput(path,raw,bootRef.current),mode,ready:mode==='instant'});
   if(!blocked.current&&!Array.from(edits.current.values()).some(e=>e.issue==='configErrInvalid'))setError('');
   setNotice('');setDiscard(false);projectDraft();
   if(mode==='instant')return dispatch();
   if(mode==='input'&&!composing.current.has(id)&&edits.current.has(id)){
    timers.current.set(id,setTimeout(()=>flush(id),600));
   }
  }
  function flush(id){
   cancelTimer(id);const edit=edits.current.get(id);
   if(!canEdit()||!edit||edit.mode!=='input'||edit.issue||composing.current.has(id))return;
   edit.ready=true;return dispatch();
  }
  function confirm(path,confirmedDataDir){
   const id=editId(path),edit=edits.current.get(id);
   if(!canEdit()||flight.current||blocked.current||!edit||edit.mode!=='confirm'||edit.issue)return;
   if(path[2]==='projectId'&&edits.current.has(editId(['teamEndpoint'])))return;
   if(path[0]==='dataDir'&&(!confirmedDataDir||edit.raw!==customDir||revision!==bootRef.current.revision))return;
   edit.ready=true;edit.confirmedDataDir=confirmedDataDir;return dispatch();
  }
  function cancel(path){
   const id=editId(path);if(flight.current?.has(id))return;
   cancelTimer(id);edits.current.delete(id);projectDraft();
   if(path[0]==='dataDir')setDirCheck(null);
   if(!blocked.current&&!Array.from(edits.current.values()).some(e=>e.issue==='configErrInvalid'))setError('');
  }
  function stopQueue(code){blocked.current=code;setError(code);setNotice('');}
  async function observeRuntime(rev){
   const controller=new AbortController();statusRead.current=controller;
   try{
    const result=await rpcRef.current('bootstrap',{},controller.signal);
    if(controller.signal.aborted||!mounted.current||bootRef.current?.revision!==rev)return;
    if(result?.error?.code==='forbidden'){withdraw();return;}
    if(!result?.ok||!plain(result.value?.config))return;
    if(result.value.revision!==rev){stopQueue('config_conflict');return;}
    const value=result.value;
    if(value.activation?.state==='disabled'&&value.config.enabled===true)updateBoot({...value,activation:{state:'unconfirmed'}});
    else updateBoot(value);
   }catch{/* Configuration was acknowledged; do not infer activation on transport loss. */}
  }
  async function dispatch(){
   if(!canEdit()||flight.current||blocked.current)return;
   const batch=new Map([...edits.current].filter(([,e])=>e.ready&&!e.issue));
   if(!batch.size)return;
   const base=bootRef.current,config=applyEdits(base.config,batch.values(),true);
   const confirmedDataDir=batch.get(editId(['dataDir']))?.confirmedDataDir;
   const finish=value=>{
    for(const [id,edit] of batch)if(edits.current.get(id)===edit)edits.current.delete(id);
    updateBoot(value);setNotice('configSaved');
   };
   if(stable(config)===stable(base.config)){finish(base);return;}
   statusRead.current?.abort();flight.current=batch;setSaving(true);setError('');setNotice('');invalidate();
   try{
    // An edit may reload the Host. A lost response is not permission to repeat it.
    let result;
    try{result=await rpcRef.current('save',{revision:base.revision,config,...(confirmedDataDir?{confirmedDataDir}:{})});}
    catch{/* Reconcile a transport error by reading back the submitted snapshot. */}
    if(!mounted.current)return;
    if(result?.ok&&typeof result.value?.revision==='string'&&plain(result.value.config)){
     const {revision,config:accepted,effectiveDataDir,storageIssue}=result.value;
     finish({...base,revision,config:accepted,effectiveDataDir:effectiveDataDir??base.effectiveDataDir,storageIssue,activation:{state:'unconfirmed'}});
    }else{
     const code=result?.error?.code;
     if(code==='forbidden'){withdraw();return;}
     if(code&&!['save_failed','save_unknown','transport_unknown','request_aborted'].includes(code)){
      if(code==='invalid_configuration'||code==='invalid_request'){
       for(const [id,e] of batch)if(edits.current.get(id)===e){e.ready=false;e.issue='configErrInvalid';}
       setError(code);projectDraft();
      }else stopQueue(code);
      return;
     }
     setChecking(true);const fresh=await rpcRef.current('bootstrap',{});
     if(!mounted.current)return;
     if(fresh?.error?.code==='forbidden'){withdraw();return;}
     if(!fresh?.ok||fresh.value?.storageIssue||typeof fresh.value?.revision!=='string'||stable(fresh.value.config)!==stable(config)){stopQueue('save_unknown');return;}
     finish(fresh.value);
    }
    onSaved?.();
   }catch{if(mounted.current)stopQueue('save_unknown');}
   finally{
    flight.current=null;
    if(mounted.current){
     setSaving(false);setChecking(false);
     if(!blocked.current&&bootRef.current){
      if([...edits.current.values()].some(e=>e.ready&&!e.issue))void dispatch();
      else if(bootRef.current.activation?.state==='unconfirmed')void observeRuntime(bootRef.current.revision);
     }
    }
   }
  }
  const refresh=()=>{if(edits.current.size||tokenDraft){setDiscard(true);return;}return load();};
  const projectionIncomplete=boot?.issues?.includes('configuration_projection_incomplete');
  const readonly=boot?.canSave!==true||projectionIncomplete,busy=loading||saving,locked=readonly||loading||!!blocked.current;
  const button=(label,onClick,extra={})=>h('button',{type:'button',className:'mp-config-button',disabled:busy,onClick,...extra},label);
  const status=(message,tone='neutral')=>h('div',{className:'mp-config-callout','data-tone':tone,role:tone==='error'?'alert':'status'},message);
  const editFor=path=>edits.current.get(editId(path));
  function inputProps(path,mode='input'){
   const id=editId(path),issue=editFor(path)?.issue;
   return {disabled:locked,'aria-invalid':!!issue,onChange:e=>prepare(path,e.target.value,mode),onBlur:()=>flush(id),
    onCompositionStart:()=>{composing.current.add(id);cancelTimer(id);},
    onCompositionEnd:e=>{composing.current.delete(id);prepare(path,e.target.value,mode);}};
  }
  function field(label,path,value,{mode='input',hint,wide=false,...extra}={}){
   const issue=editFor(path)?.issue;
   return h('label',{className:'mp-config-field','data-wide':wide,key:editId(path)},h('span',null,label),
    h('input',{type:'text','aria-label':label,value:value??'',autoComplete:'off',maxLength:4096,...inputProps(path,mode),...extra}),
    hint?h('small',null,hint):null,issue?h('small',{role:'alert'},tx(issue)):null);
  }
  function toggle(label,path,checked,hint,extra={}){
   return h('label',{className:'mp-config-toggle'},h('span',null,h('strong',null,label),hint?h('small',null,hint):null),
    h('input',{type:'checkbox',role:'switch','aria-label':label,checked:checked===true,disabled:locked,onChange:e=>prepare(path,e.target.checked,'instant'),...extra}));
  }
  const section=(title,children,help,ariaLabel=title)=>h('section',{className:'mp-config-section','aria-label':ariaLabel},
   title?h('header',null,h('h3',null,title),help?h('p',null,help):null):null,h('div',{className:'mp-config-section-body'},...children));
  function destination(path,action,warning){
   const edit=editFor(path);if(!edit)return null;
   const pendingServer=path[2]==='projectId'&&!!editFor(['teamEndpoint']);
   return h('div',{className:'mp-config-confirm'},h('p',null,pendingServer?tx('configConfirmServerFirst'):edit.raw?tx(warning):tx('configClearTarget')),
    h('div',{className:'mp-config-inline-actions'},button(action,()=>confirm(path),{className:'mp-config-button mp-config-primary',disabled:locked||busy||pendingServer||!!edit.issue}),button(tx('configCancel'),()=>cancel(path))));
  }
  if(view==='summary')return h('p',{className:'mp-config-summary'},tx('configSummary'));
  if(!boot||!draft)return h('section',{className:'mp-configuration','aria-label':tx('configTitle'),'aria-busy':loading},h('style',null,configurationStyles),h('h2',null,tx('configTitle')),status(loading?tx('configLoading'):tx(errorKey(error)),error?'error':'neutral'),!loading?button(tx('configRetry'),load):null);
  const workspaces=boot.workspaces??[],defaults=boot.defaults??{},semantic={...defaults.semanticRetrieval,...draft.semanticRetrieval};
  const reviewValues={...defaults.review,...draft.review},bounds=boot.reviewBounds??{};
  const activeLearningValues={enabled:true,...defaults.activeLearning,...draft.activeLearning};
  const contextValues={...extractionContextDefaults,...defaults.extractionContext,...draft.extractionContext},contextBounds=boot.extractionContextBounds??extractionContextBounds;
  const exclusions=draft.excludedWorkspaces??defaults.excludedWorkspaces??[];
  const catalogValue=catalog?.sessionId===sessionId&&catalog?.revision===revision?catalog?.value:undefined;
  const historyEnabled=draft.historyEnabled??defaults.historyEnabled??true,enabled=draft.enabled??defaults.enabled??false;
  const originalTool=draft.originalTool??defaults.originalTool??false;
  const credentialsCurrent=!!savedEndpoint&&draft.teamEndpoint===savedEndpoint,activeAccess=credentialsCurrent&&access?.endpoint===savedEndpoint?access:null;
  const shown=workspaces.filter(row=>[row.title,row.storageId].some(s=>s.toLowerCase().includes(query.trim().toLowerCase())));
  const directory=projectAccess&&projects?.access===projectAccess?projects:null;
  const projectHint=!directory?'configProjectsLoading':directory.error?'configProjectsFailed':!directory.rows.length?'configProjectsEmpty':directory.truncated?'configProjectsPartial':'configProjectsReady';
  const workspaceSection=section(tx('configWorkspace'),[
   projectAccess?h('div',{className:'mp-config-inline-actions'},h('small',{role:'status'},tx(projectHint)),button(tx('configProjectsRefresh'),()=>setRefreshProjects(n=>n+1),{disabled:!directory||busy})):null,
   workspaces.length?h('div',{className:'mp-config-search'},h('input',{type:'search',value:query,placeholder:tx('configSearchHint'),'aria-label':tx('configSearch'),onChange:e=>setQuery(e.target.value)}),h('small',{'aria-live':'polite'},`${shown.length} / ${workspaces.length}`),query?button(tx('configClear'),()=>setQuery(''),{disabled:false}):null):status(tx('configNoWorkspaces')),
   workspaces.length&&!shown.length?status(tx('configNoMatch')):null,
   ...shown.map(({storageId:key,title})=>{
    const row=workspaceDraft(draft,key),state=own(probes,key)?probes[key]:undefined,name=projectName(row.projectId),contribute=row.contributeRemote!==false;
    const scoped=label=>tx(label)+' · '+title;
    const projectPath=['workspaces',key,'projectId'];
    const remoteStatus=editFor(projectPath)||editFor(['teamEndpoint'])?'configPendingTarget':!name?'configNoProject':!draft.teamEndpoint?'configNoEndpoint':!contribute?'configReadOnlyRemote':activeAccess?.configured?'configRemoteReady':'configNeedsAccess';
    return h('details',{className:'mp-config-workspace',key,'aria-label':title},
     h('summary',null,h('span',{className:'mp-config-workspace-head'},h('span',null,h('strong',null,title),h('small',{className:'mp-config-path',title:key},key)),
      h('small',{className:'mp-config-workspace-state'},tx(row.autoDistill!==false?'configAutoOn':'configAutoOff'),' · ',tx(remoteStatus)))),
     h('div',{className:'mp-config-workspace-body'},
      toggle(tx('configAutoDistill'),['workspaces',key,'autoDistill'],row.autoDistill!==false,tx('configAutoHint'),{'aria-label':scoped('configAutoDistill')}),
      h('div',{className:'mp-config-fields'},
       directory?.rows.length?h('label',{className:'mp-config-field'},tx('configExisting'),
        h('select',{'aria-label':scoped('configExisting'),value:directory.rows.includes(name)?name:'',disabled:locked,
         onChange:e=>{const choice=e.target.value;if(directory.rows.includes(choice))prepare(projectPath,choice,'confirm');}},
         h('option',{value:'',disabled:true},tx('configPickProject')),...directory.rows.map(id=>h('option',{key:id,value:id},id)))):null,
       field(tx('configProjectId'),projectPath,row.projectId,{mode:'confirm',wide:!directory?.rows.length,'aria-label':scoped('configProjectId'),hint:tx('configProjectHint'),maxLength:256,spellCheck:false})),
      destination(projectPath,scoped('configProjectApply'), 'configProjectWarning'),
      toggle(tx('configContribute'),['workspaces',key,'contributeRemote'],contribute,tx('configContributeHint'),{'aria-label':scoped('configContribute'),disabled:locked||!!editFor(projectPath)||!!editFor(['teamEndpoint'])}),
      h('div',{className:'mp-config-probe'},button(scoped('configTest'),()=>probe(key),{disabled:locked||busy||state?.status==='testing'||boot.config.enabled!==true||!credentialsCurrent||!name||!!editFor(projectPath)?.issue}),
       state?h('div',{'aria-live':'polite','aria-label':tx('configProbeResult'),role:state.status==='error'?'alert':'status'},state.status==='testing'?tx('configTesting'):state.status==='stale'?tx('configStale'):state.status==='error'?tx(state.credentialCommitted?(state.code==='request_aborted'?'configCommitCancelled':'configCommitFailed'):connectionErrorKey(state.code)):h('strong',null,tx('configProbeSuccess')+' · '+state.value.latencyMs+' '+tx('configLatency'))):null)));
   })],tx('configWorkspaceHelp'));
  const remoteSection=section(tx('configRemote'),[
   status(tx('configSyncNotice')),
   h('div',{className:'mp-config-fields'},field(tx('configEndpoint'),['teamEndpoint'],draft.teamEndpoint,{mode:'confirm',spellCheck:false,placeholder:'https://memory.example/v4'}),field(tx('configUsername'),['username'],draft.username??defaults.username,{maxLength:128,spellCheck:false})),
   destination(['teamEndpoint'],tx('configServerApply'),'configServerWarning'),
   credentialsCurrent?h('div',{className:'mp-config-subsection'},
    activeAccess?.anonymous?status(tx('configAnonymous'),'warning'):activeAccess?.error?status(activeAccess.error==='registration_disabled'?tx('configRegistrationDisabled'):tx(connectionErrorKey(activeAccess.error)),'error'):status(tx(!activeAccess||activeAccess.busy?'configTesting':activeAccess.configured?'configTokenSet':'configTokenMissing')),
    h('div',{className:'mp-config-inline-actions'},button(tx(activeAccess?.anonymous?'configAccessRefresh':'configTokenRefresh'),()=>teamAccess(),{disabled:locked||busy||activeAccess?.busy}),
     activeAccess?.configured&&!activeAccess.anonymous&&!replaceToken?button(tx('configTokenReplace'),()=>setReplaceToken(true),{disabled:locked}):null),
    activeAccess&&!activeAccess.anonymous&&(!activeAccess.configured||activeAccess.error||replaceToken)?h('label',{className:'mp-config-field'},tx('configAccessToken'),h('input',{type:'password','aria-label':tx('configAccessToken'),value:tokenDraft,onChange:e=>setTokenDraft(e.target.value),maxLength:256,spellCheck:false,autoComplete:'new-password',disabled:locked||activeAccess.busy})):null,
    !activeAccess?.anonymous&&(tokenDraft||replaceToken)?h('div',{className:'mp-config-inline-actions'},button(tx('configTokenSave'),()=>teamAccess('save-team-token',tokenDraft),{disabled:locked||busy||activeAccess?.busy||!tokenValid(tokenDraft)}),button(tx('configCancel'),()=>{setTokenDraft('');setReplaceToken(false);}),tokenDraft&&!tokenValid(tokenDraft)?status(tx('configTokenInvalid'),'warning'):null):null):null
  ],tx('configTeamHelp'));
  const modelOptions=(catalogValue?.groups??[]).flatMap(group=>group.models.map(model=>({provider:group.id,model:model.id,label:`${group.name} / ${model.name}`})));
  const modelIndex=modelOptions.findIndex(item=>item.provider===draft.extractionModel?.provider&&item.model===draft.extractionModel?.model);
  const writes=draft.writeEnabled??defaults.writeEnabled??true,confirmWrites=draft.confirmWrites??defaults.confirmWrites??false;
  const pauseReason=!writes?'configPauseWrite':confirmWrites?'configPauseConfirm':null;
  const general=[
   section(null,[
    toggle(tx('configActiveLearning'),['activeLearning','enabled'],activeLearningValues.enabled!==false,tx('configActiveLearningHelp')),
    toggle(tx('configAutoReview'),['review','enabled'],reviewValues.enabled,tx('configAutoReviewHelp')),
    reviewValues.enabled&&pauseReason?status(tx(pauseReason),'warning'):null,
    h('details',{className:'mp-config-advanced'},h('summary',null,tx('configTiming')),
     h('div',{className:'mp-config-fields'},...Object.entries(numericReview).map(([key,[label,scale,help]])=>{
      const value=reviewValues[key],range=bounds[key],valid=Array.isArray(range)&&range.length===2&&range.every(Number.isSafeInteger);
      const rangeText=valid?`${range[0]/scale}–${range[1]/scale}`:tx('configBoundsMissing');
      return field(tx(label),['review',key],typeof value==='number'?String(value/scale):value,{...(scale===1000?{inputMode:'decimal',maxLength:16}:{type:'number',step:1,min:valid?range[0]:undefined,max:valid?range[1]:undefined}),disabled:locked||!valid,hint:[rangeText,help?tx(help):''].filter(Boolean).join(' · ')});
     })),
     toggle(tx('configWatermark'),['review','persistWatermark'],reviewValues.persistWatermark,tx('configWatermarkHelp')),
     h('label',{className:'mp-config-field'},h('span',null,tx('configAgentTeams')),h('select',{'aria-label':tx('configAgentTeams'),value:reviewValues.agentTeams??'pause',disabled:locked,onChange:e=>{const value=e.target.value;if(value==='pause'||value==='scoped')prepare(['review','agentTeams'],value,'instant');}},h('option',{value:'pause'},tx('configAgentPause')),h('option',{value:'scoped'},tx('configAgentScoped'))),h('small',null,tx('configAgentHelp'))))
   ],null,tx('configReviewGroup')),
   section(tx('configExtractionTitle'),[
    h('div',{className:'mp-config-model'},h('select',{'aria-label':tx('configExtractionTitle'),disabled:locked,value:draft.extractionModel?(modelIndex<0?'stored':String(modelIndex+1)):'',onChange:e=>{
     const value=e.target.value;if(value==='')prepare(['extractionModel'],undefined,'instant');else if(modelOptions[Number(value)-1]){const {provider,model}=modelOptions[Number(value)-1];prepare(['extractionModel'],{provider,model},'instant');}
    }},h('option',{value:''},tx('configModelFollow')),draft.extractionModel&&modelIndex<0?h('option',{value:'stored'},`${draft.extractionModel.provider} / ${draft.extractionModel.model}`):null,
     ...modelOptions.map((route,index)=>h('option',{value:String(index+1),key:index},route.label))),
     button(tx(catalogLoading?'configModelsLoading':'configModelsLoad'),loadCatalog,{disabled:busy||catalogLoading})),
    catalogValue?.effective?h('p',{className:'mp-config-route'},tx('configModelEffective')+': ',h('code',null,`${catalogValue.effective.provider} / ${catalogValue.effective.model}`),' · ',tx(({fixed:'configRouteFixed',session:'configRouteSession','dsh-default':'configRouteDefault'})[catalogValue.effective.source]??'configModelFollow')):null,
    catalogValue?.unavailable?status(tx('configModelUnusable'),'warning'):null,
    catalogValue?.failures?.length?status(h('div',null,tx('configModelsPartial'),h('ul',null,...catalogValue.failures.map(({id,name})=>h('li',{key:id},name)))),'warning'):null,catalogError?status(tx(errorKey(catalogError)),'error'):null,
    h('details',{className:'mp-config-advanced'},h('summary',null,tx('configExtractionContext')),
     h('p',{className:'mp-config-muted'},tx('configExtractionContextHelp')),
     h('div',{className:'mp-config-fields'},...Object.entries(numericExtractionContext).map(([key,[label,help]])=>{
      const value=contextValues[key],range=contextBounds[key],valid=Array.isArray(range)&&range.length===2&&range.every(Number.isSafeInteger);
      return field(tx(label),['extractionContext',key],typeof value==='number'?String(value):value,{type:'number',step:1,min:valid?range[0]:undefined,max:valid?range[1]:undefined,disabled:locked||!valid,hint:[valid?`${range[0]}–${range[1]}`:tx('configBoundsMissing'),help?tx(help):''].filter(Boolean).join(' · ')});
     })))
   ],tx('configExtractionHelp'),tx('configModelGroup')),
   section(tx('configPermissions'),[
    toggle(tx('configWrite'),['writeEnabled'],writes,tx('configWriteHelp')),
    toggle(tx('configConfirm'),['confirmWrites'],confirmWrites,tx('configConfirmHelp')),
    toggle(tx('configHistory'),['historyEnabled'],historyEnabled,tx('configHistoryHelp'))
   ])
  ];
  const storage=[section(tx('configIdentity'),[
   h('dl',{className:'mp-config-review'},h('dt',null,tx('configActiveDir')),h('dd',null,boot.effectiveDataDir??'—'),boot.effectiveDataDir!==defaults.dataDir?[h('dt',null,tx('configDefaultDir')),h('dd',null,defaults.dataDir??'—')]:null),
   customDir===undefined?h('div',{className:'mp-config-inline-actions'},button(tx('configUseCustom'),()=>prepare(['dataDir'],'','confirm'),{disabled:locked||changedDir})):h('div',{className:'mp-config-fields'},field(tx('configDataDir'),['dataDir'],customDir,{wide:true,mode:'confirm'}),h('div',{className:'mp-config-inline-actions'},button(tx('configRestoreDefault'),()=>prepare(['dataDir'],undefined,'confirm'),{disabled:locked}))),
   changedDir?h('div',{className:'mp-config-confirm'},!dirResult?status(tx('configCheckDir')):dirResult.code?status(tx(errorKey(dirResult.code)),'error'):h('p',null,`${boot.effectiveDataDir??'—'} → ${dirResult.dataDir}`),h('p',null,tx('configDirHelp')),
    h('div',{className:'mp-config-inline-actions'},dirResult?.dataDir&&!dirResult.code?button(tx('configDirChange'),()=>confirm(['dataDir'],dirResult.dataDir),{disabled:busy||locked||!!blocked.current,className:'mp-config-button mp-config-primary'}):null,button(tx('configDirCancel'),()=>cancel(['dataDir'])))):null
  ],tx('configStorageHint')),
  section(tx('configAccess'),[
   toggle(tx('configOriginal'),['originalTool'],originalTool,tx('configOriginalHelp')),
   h('label',{className:'mp-config-field'},h('span',null,tx('configExcluded')),h('textarea',{'aria-label':tx('configExcluded'),...inputProps(['excludedWorkspaces']),rows:3,value:exclusions.join('\n'),onChange:e=>prepare(['excludedWorkspaces'],e.target.value.split(/\r?\n/u),'input'),onCompositionEnd:e=>{composing.current.delete(editId(['excludedWorkspaces']));prepare(['excludedWorkspaces'],e.target.value.split(/\r?\n/u),'input');}}),h('small',{role:editFor(['excludedWorkspaces'])?.issue?'alert':undefined},tx(editFor(['excludedWorkspaces'])?.issue??'configExcludedHelp')))
  ]),
  section(tx('configRetrieval'),[
   toggle(tx('configSemanticPersonal'),['semanticRetrieval','personal'],semantic.personal),toggle(tx('configSemanticTeam'),['semanticRetrieval','team'],semantic.team),
   field(tx('configSemanticThreshold'),['semanticRetrieval','threshold'],semantic.threshold??0.74,{inputMode:'decimal',maxLength:8,hint:tx('configSemanticThresholdHelp')})
  ],tx('configSemanticHelp'))];
  const groups=[['general','configGeneral',general],['workspace','configWorkspace',workspaceSection],['team','configRemote',remoteSection],['privacy','configPrivacy',storage]];
  const area=path=>({workspaces:'workspace',teamEndpoint:'team',username:'team',semanticRetrieval:'privacy',dataDir:'privacy',excludedWorkspaces:'privacy',originalTool:'privacy'})[path[0]]??'general';
  const outstanding=[...edits.current.values()];
  const invalid=outstanding.some(e=>e.issue)||changedDir&&dirResult?.code;
  const message=projectionIncomplete?'configProjectionReadonly':readonly?'configReadonly':checking?'configChecking':saving?'configSaving':error?'configBlocked':invalid?'configFix':
   outstanding.some(e=>e.mode==='confirm')?'configPending':tokenDraft?'configTokenPending':outstanding.length?'configWaiting':notice||'configAuto';
  const runtime=boot.activation?.state;
  const currentState=({active:'configActive',disabled:'configOff',failed:'configStopped','waiting-dependencies':'configStarting'})[runtime]??'configCheckingRuntime';
  function switchGroup(key){
   setGroup(key);const node=top.current;
   if(node&&node.parentElement.getBoundingClientRect().top<node.getBoundingClientRect().top-2)node.parentElement.scrollIntoView({block:'start'});
  }
  return h('section',{className:'mp-configuration','aria-label':tx('configTitle'),'aria-busy':busy},h('style',null,configurationStyles),
   h('header',{className:'mp-config-sticky',ref:top},
    h('div',{className:'mp-config-master'},
     toggle(tx('configEnabled'),['enabled'],enabled,null,{'aria-label':tx('configEnabled')}),
     h('div',{className:'mp-config-feedback'},h('span',{className:'mp-config-runtime','data-state':runtime},tx(currentState)),
      h('span',{role:'status','aria-live':'polite','data-warn':!!(error||invalid)},tx(message)),button(tx('configRefresh'),refresh,{className:'mp-config-button mp-config-refresh'}))),
    h('nav',{className:'mp-config-nav','aria-label':tx('configTitle')},...groups.map(([key,label])=>button(tx(label),()=>switchGroup(key),{key,disabled:false,'aria-pressed':group===key,'data-pending':outstanding.some(e=>area(e.path)===key&&(!e.ready||e.issue))||key==='team'&&!!tokenDraft,className:'mp-config-group'}))),
    error?status(h('div',{className:'mp-config-inline-actions'},tx(errorKey(error)),button(tx('configReload'),refresh)),'error'):null,
    discard?status(h('div',null,h('p',null,tx('configDiscardQuestion')),h('div',{className:'mp-config-inline-actions'},button(tx('configDiscard'),load),button(tx('configKeep'),()=>setDiscard(false)))),'warning'):null),
   projectionIncomplete?status(tx('configErrProjection'),'warning'):null,
   runtime==='failed'?status(h('div',null,h('strong',null,tx('configRuntimeFailed')),h('p',null,tx(errorKey(boot.activation.code)))),'warning'):
    runtime==='waiting-dependencies'?status(tx('configRuntimeWaiting'),'warning'):runtime==='disabled'?status(tx('configRuntimeDisabled')):runtime==='unconfirmed'?status(tx('configRuntimeUnconfirmed')):null,
   boot.storageIssue?status(tx(errorKey(boot.storageIssue)),'error'):null,
   ...groups.map(([key,label,body])=>h('div',{className:'mp-config-sections',key,hidden:group!==key,'aria-label':tx(label)},...(Array.isArray(body)?body:[body]))));
 };
}
