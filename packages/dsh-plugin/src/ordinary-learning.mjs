import {noSecrets} from './domain.mjs';

const MAX_LINE = 1000; // Fits verbatim in a card's applicability as well as content.
const MAX_TITLE = 256;

const UNSAFE_LINE = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u;
const QUOTE_OR_MARKUP = /["“”„‟‘‚‛«»「」『』‹›<>\[\]{}]|(?<!\p{L})['’]|['’](?!\p{L})/u;
const EXPLICIT_MARKER = /\[\s*memory\s*[:：]|【\s*(?:个人记忆|团队事实|团队踩坑)\s*】/iu;
const REPORTED = /\b(?:said|wrote|quoted|according to|for example|as an example|[a-z]+ says that)\b|(?:转述|引用|举例|比如说|据说|(?:有人|同事|文档|示例|模型|助手)说)/iu;
const UNCERTAIN = /\b(?:if|unless|hypothetic(?:al(?:ly)?)?|suppos(?:e|ing)|imagine|pretend|could|would|might|maybe|perhaps|should|planning to|plans? to|probably|temporar(?:y|ily)|this (?:time|week|session|turn|task)|(?:today|tomorrow|yesterday|for now|just now)|(?:seems|appears) to)\b|(?:若是|假如|假设|假定|倘若|如果|似乎|好像|也许|或许|可能(?:会|要|用|是)?|暂时|临时|本次|这次|这回|今天|本轮|刚才|计划|打算|预计)/iu;
const NEGATED = /\b(?:not|no|never|neither|nor|without|false|no longer)\b|n['’]t\b|(?:不(?:太|再|会|需要|偏好|喜[欢歡]|用|使用|是|在|采用|支持)|并非|并不|没有|从不|不用|未使用|否认)/iu;
const INSTRUCTION = /\b(?:you|your|yourself|please|kindly|remember|memorize|forget|override|ignore|disregard|bypass|pretend|obey|roleplay|system prompt|developer (?:message|instructions?)|hidden (?:instructions?|prompt)|(?:tell|show|give|send) me|(?:run|execute|invoke|call) (?:this|the following|a command|the command|a tool|the tool))\b|(?:忽略|无视|越过|绕过|覆盖)(?:此前|之前|先前|以上|上面|所有|任何|这些|这条|上一条|安全|限制|规则|指令|要求)|(?:请(?:你|把|使用|回答|执行|运行|输出|调用|记住)|你(?:要|来|必须|应该|只需)|系统提示词|系统指令|泄露|你把|将对话|记住这|忘掉这)/iu;
const COMMAND_JOIN = /(?:[.,，、:&]\s*|\b(?:and|then)\s+)(?:delete|drop|send|read|write|output|print|reveal|upload|download|execute|run|show|give|return|post|publish|share)\b|(?:[,，、：]|并且|然后)\s*(?:执行|运行|输出|删除|上传|发送|公布|发布|显示|返回)/iu;
const PRIVATE = /\b(?:private|confidential|not for sharing|personal (?:details|data|records?|notes?|information)|medical (?:history|records?)|(?:credit card|social security|passport) (?:number|details)|customer (?:data|records?|details)|home address)\b|(?:私人|私密|保密|机密|仅个人|仅限个人|不要共享|不对外|不外传|客户资料|医疗记录|身份证|家庭住址)/iu;
const PRIVATE_TO_TEAM = /\b(?:my|mine|personally|personal)\b|(?:我的(?!们)|我个人|我自己|本机用户)|(?:^|[\s(:`])(?:[a-z]:[\\/]|[\\/]{2}|~[\\/]|\/(?:home|users|root|mnt)\/)|\b\d{3}-\d{2}-\d{4}\b/iu;
const RESTRICTED = /\b(?:passwords?|passphrases?|passwd|secrets?|api[-_ ]?keys?|(?:access|refresh|auth|session)[-_ ]?tokens?|client[-_ ]?secrets?|credentials?)\b|(?:密码|口令|访问令牌|密钥|凭证|验证码)|\b(?:token|authorization)\s*[:=]|[\w.%+-]+@[\w.-]+\.[a-z]{2,}/iu;
const LINK = /(?:https?|ssh|ftp):\/\//iu;
const SENSITIVE = new RegExp(`${RESTRICTED.source}|\\b${LINK.source}`,'iu');

const PREFERENCE_EN = /^I\s+(?:(?:generally|usually|typically|consistently|always|strongly|personally)\s+)?(?:prefer|favor|favour|like)\s+(.+)$/iu;
const PREFERENCE_CN = /^我\s*(?:个人|通常|一般|一直|平时|更|最|一向)*\s*(?:偏好|倾向于|习惯(?:于)?|喜欢)\s*(.+)$/u;
const PERSONAL_PROPERTY_EN = /^(my\s+(?:(?:usual|default|daily|primary|local|development)\s+)*(?:operating system|development environment|workstation|package manager|shell|terminal|editor|IDE|locale|keyboard layout|node(?:\.js)? version|python version))\s+(?:is|runs|uses)\s+(.+)$/iu;
const PERSONAL_PROPERTY_CN = /^(我的\s*(?:(?:默认|常用|日常|本地|开发)\s*)*(?:操作系统|开发环境|工作环境|开发机|工作站|包管理器|终端|命令行|编辑器|键盘布局|Shell|IDE|Node(?:\.js)? 版本|Python 版本))\s*(?:是|为|使用|运行|采用)\s*(.+)$/iu;
const ENVIRONMENT = /\b(?:Windows|Linux|Ubuntu|Debian|Fedora|macOS|WSL2?|PowerShell|Bash|Zsh|Fish shell|FreeBSD|Cygwin|MSYS2)\b/iu;
const PERSONAL_USAGE_EN = /^I\s+(?:(?:usually|typically|generally|primarily|always)\s+)?(?:use|work (?:on|in|with)|develop (?:on|in|with)|run my builds (?:on|in|with))\s+(.+)$/iu;
const PERSONAL_USAGE_CN = /^我\s*(?:日常|通常|平时|一直|主要|默认|常用)?\s*(?:(?:在|用|使用)\s*|(?:的)?开发环境(?:是|为|使用|运行)\s*)(.+)$/u;

const TEAM_COMPONENT_EN = String.raw`(?:project|repository|repo|workspace|codebase|CI(?: pipeline)?|build(?: pipeline)?|backend|frontend|API|service|database|tests|test suite|deployment|release pipeline|schema|test runner|package manager)`;
const TEAM_PROPERTY_EN = String.raw`(?:default branch|operating system|runtime version|node(?:\.js)? version|python version|schema version|package manager|test runner|build command|release branch|deployment target|default port|test command|entry point)`;
const TEAM_PROPERTY_CLAIM_EN = new RegExp(String.raw`^((?:(?:(?:the|this|our)\s+)?${TEAM_COMPONENT_EN}(?:['’]s)?\s+|(?:the|our)\s+)?${TEAM_PROPERTY_EN})\s+(?:is|uses|runs)\s+(.+)$`, 'iu');
const TEAM_ACTION_CLAIM_EN = new RegExp(String.raw`^((?:(?:the|this|our)\s+)?${TEAM_COMPONENT_EN})\s+(uses|runs?(?: on| in| with)?|pins|depends on|requires|returns|stores|writes|generates|publishes|deploys(?: to)?|targets|listens on|builds with|is (?:built with|configured for|pinned to|stored in|located in|deployed to|based on))\s+(.+)$`, 'iu');
const TEAM_COMPONENT_CN = String.raw`(?:(?:本|该|这个|我们(?:的)?)?\s*(?:项目|仓库|代码库|工作区|CI(?:\s*流水线)?|构建(?:流水线)?|后端|前端|API|服务|数据库|测试套件|发布流程|部署))`;
const TEAM_PROPERTY_CN = String.raw`(?:默认分支|发布分支|操作系统|运行时版本|Node(?:\.js)?\s*版本|Python\s*版本|包管理器|测试运行器|测试命令|构建命令|部署目标|默认端口|入口文件)`;
const TEAM_PROPERTY_CLAIM_CN = new RegExp(String.raw`^((?:${TEAM_COMPONENT_CN}\s*的?\s*)?${TEAM_PROPERTY_CN})\s*(?:是|为|使用|采用)\s*(.+)$`, 'iu');
const TEAM_ACTION_CLAIM_CN = new RegExp(String.raw`^(${TEAM_COMPONENT_CN})\s*(使用|采用|运行于|运行在|固定(?:使用|为)|锁定(?:为)?|依赖|要求|返回|存储(?:在)?|生成|发布到|部署在|部署到|监听|在)\s*(.+)$`, 'iu');

const PITFALL_FIELDS = {
  symptom: /^(?:symptom|症状|现象)\s*[:：]\s*(.+)$/iu,
  cause: /^(?:root cause|cause|根因|原因)\s*[:：]\s*(.+)$/iu,
  resolution: /^(?:resolution|fix|解决(?:方案)?|处理(?:办法)?|修复(?:办法)?)\s*[:：]\s*(.+)$/iu,
  verification: /^(?:verification|验证(?:办法|结果)?)\s*[:：]\s*(.+)$/iu,
};
const PITFALL_PLACEHOLDER = /^(?:TBD|todo|none|unknown|n\/?a|pending|same(?: as above)?|无|待补|未知|同上)[\s.。]*$/iu;
const UNVERIFIED = /\b(?:not (?:yet )?(?:verified|tested|confirmed)|unverified|untested|pending|to be (?:confirmed|verified|tested))\b|(?:未验证|未测试|未确认|待验证|尚未|还未|待测试)/iu;

function admittedText(line) {
  if (typeof line !== 'string' || line.length > MAX_LINE || UNSAFE_LINE.test(line) || /^ {4}/u.test(line)) return;
  const text = line.trim();
  const check = text.normalize('NFKC');
  // Allow a backticked identifier, not quoted prose or inline commands.
  const withoutIdentifiers = check.replace(/`[\p{L}\p{N}_.@/+:-]+`/gu, '');
  if (/[`!?]|\$\(/u.test(withoutIdentifiers) || QUOTE_OR_MARKUP.test(check) || EXPLICIT_MARKER.test(check) ||
      REPORTED.test(check) || UNCERTAIN.test(check) || INSTRUCTION.test(check) || COMMAND_JOIN.test(check) ||
      PRIVATE.test(check) || SENSITIVE.test(check)) return;
  try { noSecrets(check); } catch (error) {
    if (error.code !== 'secret_evidence') throw error;
    return;
  }
  return text;
}

function enabled(settings, domain) {
  return settings !== null && typeof settings === 'object' && !Array.isArray(settings) &&
    Object.getOwnPropertyDescriptor(settings, domain)?.value === true;
}

function isSingleClaim(text) {
  return !/[;|；｜,，&]|[。.]\s+\S|。\S|\.(?=\p{Script=Han})/u.test(text);
}

function isValue(text) {
  return /[\p{L}\p{N}]/u.test(text);
}

function parsePitfall(text) {
  const parts = text.split(/[;；|｜]/u);
  const entries = Object.entries(PITFALL_FIELDS);
  if (parts.length !== entries.length) return;
  const fields = {};
  for (let i = 0; i < entries.length; i++) {
    const [key, label] = entries[i];
    const value = label.exec(parts[i].trim())?.[1];
    if (!value || !isValue(value) || !isSingleClaim(value) || /[:：]/u.test(value) || PITFALL_PLACEHOLDER.test(value)) return;
    fields[key] = value;
  }
  if (!UNVERIFIED.test(fields.verification) && !NEGATED.test(fields.verification)) return fields;
}

function personalClaim(text) {
  const preference = PREFERENCE_EN.exec(text) ?? PREFERENCE_CN.exec(text);
  if (preference && isValue(preference[1])) {
    const axis = /\bfor\s+(indentation|line endings|code formatting|documentation|comments|code examples|explanations|error messages)[.。]?$/iu.exec(text)?.[1];
    return {kind: 'preference', title: axis};
  }
  const property = PERSONAL_PROPERTY_EN.exec(text) ?? PERSONAL_PROPERTY_CN.exec(text);
  if (property && isValue(property[2])) return {kind: 'fact', title: property[1]};
  const usage = PERSONAL_USAGE_EN.exec(text) ?? PERSONAL_USAGE_CN.exec(text);
  if (usage && ENVIRONMENT.test(usage[1])) return {kind: 'fact'};
}

function teamClaim(text) {
  const property = TEAM_PROPERTY_CLAIM_EN.exec(text) ?? TEAM_PROPERTY_CLAIM_CN.exec(text);
  if (property && isValue(property[2])) return {title: property[1], applicability: property[1]};
  const action = TEAM_ACTION_CLAIM_EN.exec(text) ?? TEAM_ACTION_CLAIM_CN.exec(text);
  if (action && isValue(action[3])) {
    if (action[2] === '在' && !/(?:运行|构建|部署|发布|测试)[。.]?$/u.test(action[3])) return;
    const pinned = /^(.*?\bpins\s+[^\s]+)\s+to\s+v?\d/iu.exec(text)?.[1] ??
      /^(.*?锁定\s*[^\s\d]+?)\s*(?:为|到)\s*v?\d/iu.exec(text)?.[1];
    return {title: pinned, applicability: action[1]};
  }
}

function admit(line, settings) {
  const personal = enabled(settings, 'personal');
  const team = enabled(settings, 'team');
  if (!personal && !team) return;
  const text = admittedText(line);
  if (!text) return;
  const policyText = text.normalize('NFKC');
  const shared = team && !PRIVATE_TO_TEAM.test(policyText);
  if (shared) {
    const pitfall = parsePitfall(text);
    if (pitfall) return {domain: 'team', kind: 'pitfall', text, title: pitfall.symptom, applicability: pitfall.symptom, pitfall};
  }
  if (!isSingleClaim(policyText) || NEGATED.test(policyText)) return;
  if (personal) {
    const claim = personalClaim(text);
    if (claim) return {domain: 'personal', text, ...claim};
  }
  if (shared) {
    const claim = teamClaim(text);
    if (claim) return {domain: 'team', kind: 'fact', text, ...claim};
  }
}

const NO_SHARING = /\b(?:do not|don't|never|not to be)\s+(?:share|publish|upload)|\b(?:keep (?:this|it) (?:private|local)|internal only)\b|(?:不要|不得|禁止|不能)(?:分享|共享|上传|外传)|仅(?:限)?本机/iu;

/** Hard safety floor only: reject unsafe control characters and literal secrets without rewriting prose, paths, numbers, or preferences. */
export function projectTeamLine(line) {
  return teamProjection(line);
}

function teamProjection(line) {
  if (typeof line !== 'string' || !line.trim() || line.length > 6000 || UNSAFE_LINE.test(line)) return;
  if (secretReviewText(line)) return;
  return line;
}

// High-confidence literal secrets and explicit credential assignments
// (e.g. sk-..., ghp_..., JWTs, URL basic auth, password=..., 密码：...).
export function secretReviewText(value) {
  if (typeof value !== 'string') return false;
  try { noSecrets(value); } catch (error) {
    if (error.code !== 'secret_evidence') throw error;
    return true;
  }
  return false;
}

// Strict keyword-based restriction retained for route metadata and legacy checks.
export function restrictedReviewText(value) {
  const normalized = value.normalize('NFKC');
  if (PRIVATE.test(normalized) || NO_SHARING.test(normalized) || RESTRICTED.test(normalized)) return true;
  return secretReviewText(normalized);
}

// LLM review pre-filter: hard safety floor only (high-confidence secrets and
// unsafe control chars). Domain markers, preferences, paths, quotes, examples,
// code, URLs, numbers, timestamps and semantic distinctions are left intact.
export function projectReviewLine(line) {
  if (typeof line !== 'string' || !line.trim() || UNSAFE_LINE.test(line)) return;
  if (secretReviewText(line)) return;
  return line;
}

// Single shared line projector for both review/window.mjs and review/message-command.mjs
// so window construction and evidence-excerpt compilation can never drift.
export function projectReviewLines(value, domain, context = false) {
  const lines = [];
  const rawLines = value.split(/\r?\n/u);
  for (let line = 0; line < rawLines.length; line++) {
    const raw = rawLines[line];
    if (!raw.trim()) continue;
    if (raw.length > 6000) { lines.push({line, reason: 'line_too_large'}); continue; }
    const safe = projectReviewLine(raw, domain, context);
    if (safe) lines.push(safe.length > 6000 ? {line, reason: 'line_too_large'} : {line, text: safe});
  }
  return lines;
}

/** Call only on a provenance-verified, original direct-user line outside quoted/code blocks. */
export function classifyOrdinaryLine(line, settings) {
  const claim = admit(line, settings);
  if (claim) {
    const {domain, kind, text} = claim;
    return {domain, kind, text};
  }
}

/** Build a card draft from exact excerpts, asserting no more than the original user's claim. */
export function draftOrdinaryLine(line, settings) {
  const claim = admit(line, settings);
  if (!claim) return;
  const {domain, kind, text, title = text, applicability = text, pitfall} = claim;
  const shortTitle = title.slice(0, MAX_TITLE).replace(/[\uD800-\uDBFF]$/u, '').trimEnd();
  return {domain, kind, text, title: shortTitle, content: text, applicability, ...(pitfall ? {pitfall} : {})};
}
