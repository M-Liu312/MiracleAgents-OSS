'use strict';

function* sourceLines(goal) {
  let offset = 0;
  let fence = '';
  for (const [index, line] of goal.split('\n').entries()) {
    const start = offset;
    offset += line.length + 1;
    const text = line.trim();
    if (!text || text.startsWith('>')) continue;
    const marker = text.match(/^`{3,}|^~{3,}/)?.[0];
    if (fence) {
      if (marker?.startsWith(fence) && text === marker) fence = '';
      continue;
    }
    if (marker) { fence = marker; continue; }
    yield { index, start, line: line.trimEnd() };
  }
}

// 保存原文行号，恢复时沿用规划时的编号。跳过嵌套说明和普通资料列表。
function goalLines(goal) {
  const selected = [];
  let heading = false;
  let indent = null;
  for (const { line, index } of sourceLines(goal)) {
    const text = line.trimStart();
    const item = line.match(/^([ \t]*)(?:[-*+]\s+|\d+[、．)）]\s*|\d+\.(?!\d)\s*)(\S.*)$/);
    if (!item) {
      heading = /(?:目标|任务|要求|验收标准|验收条件|交付物|交付清单|requirements|deliverables|acceptance criteria)[：:]?$/i.test(text);
      if (heading || (indent !== null && line.length - line.trimStart().length <= indent)) indent = null;
      continue;
    }
    if (heading || (indent === null && /^\[ \]\s+\S/.test(item[2]))) indent = item[1].length;
    heading = false;
    if (indent === item[1].length && !/^\[x\](?:\s|$)/i.test(item[2])) selected.push(index);
  }
  return selected.length >= 2 ? selected : [];
}

function numberedGoal(goal, indexes) {
  if (!indexes?.length) return goal;
  const lines = goal.split('\n');
  indexes.forEach((line, index) => { lines[line] = `【目标 ${index + 1}】${lines[line]}`; });
  return lines.join('\n');
}

function invalidPlan(message) {
  throw Object.assign(new Error(message), { code: 'INVALID_TEAM_PLAN' });
}

const deliveryAction = /^(?:另外|然后|并且|同时|并|再)?(?:请|麻烦)?(?:帮我|为我)?(?:分别)?(?:给我|提供|输出|生成|撰写|编写|写|制作|给出|交付|创建|导出|整理出)\s*/;
const documentName = /^(?:一[份个套张]\s*)?(?:(?:需求|开发|设计|接口|技术|测试|部署|运维|项目|产品)文档|(?:产品|软件)?需求说明书|(?:技术|实施|部署|测试)方案|(?:验收|测试|分析|审计)报告|(?:验收|风险|交付|测试)清单|(?:开发|测试|实施)计划|(?:使用|操作|用户)手册|部署指南)$/;

// 仅拆分明确要求交付的完整名称，保留连接词在原文中的位置。
function documentParts(source, start) {
  const action = source.match(deliveryAction);
  if (!action) return null;
  const names = source.slice(action[0].length).replace(/[，。！；;!,.]$/, '').trimEnd();
  const items = names.split(/以及|和|与|及|、/).map(item => item.trim());
  if (!items.every(item => documentName.test(item)) || new Set(items).size !== items.length) return null;
  let offset = action[0].length;
  return items.map((item, i) => {
    const index = source.indexOf(item, offset);
    offset = index + item.length;
    return { start: start + (i ? index : 0), end: start + offset, required: true };
  });
}

function splitLine(line, offset, parts) {
  const boundary = /(?<literal>`[^`]*`|“[^“”]*”|「[^「」]*」|"(?:[^"\\]|\\.)*"|https?:\/\/[^\s，。；]+)|(?<separator>[，。！？；;!?]|,(?!\d)|\.(?=\s|$))|并且|同时|然后|另外|并(?=生成|输出|提供|给出|补充|列出|编写|制作|修复|创建|实现|导出|交付|分析|总结|整理)|\band then\b/gi;
  let start = 0;
  let indirect = false;
  const add = end => {
    const raw = line.slice(start, end);
    const source = raw.trim();
    if (/[\p{L}\p{N}]/u.test(source)) {
      const position = offset + start + raw.search(/\S/);
      if (/^(?:请)?(?:不|别|禁止|严禁|无需|勿|如果|假如|倘若|若|例如|比如|示例|原文|假设)/.test(source)) indirect = true;
      const documents = indirect ? null : documentParts(source, position);
      if (documents) parts.push(...documents);
      else parts.push({ start: position, end: position + source.length });
    }
    if (/[。！？；;!?.]$/.test(source)) indirect = false;
    start = end;
  };
  for (const hit of line.matchAll(boundary)) {
    if (!hit.groups.literal) add(hit.index + (hit.groups.separator ? 1 : 0));
  }
  add(line.length);
}

// 单项交付仍由规划器判断，只有至少两项明确要求才强制逐项核对。
function proseParts(goal) {
  const parts = [];
  for (const { start, line } of sourceLines(goal)) {
    if (/^\s*(?:[-*+]\s|\d+[.)、]\s|【(?:目标|片段) \d+】)/.test(line)) continue;
    splitLine(line, start, parts);
  }
  if (parts.length < 2) return [];
  if (parts.filter(part => part.required).length < 2) return parts.map(({ start, end }) => ({ start, end }));
  return parts;
}

function annotateParts(goal, parts) {
  let offset = 0;
  let number = 0;
  const chunks = [];
  parts.forEach(({ start, role }, i) => {
    const label = role === 'goal' ? `目标 ${++number}` : role === 'constraint' ? '约束'
      : role === 'context' ? '背景' : `片段 ${i + 1}`;
    chunks.push(goal.slice(offset, start), `【${label}】`);
    offset = start;
  });
  return chunks.join('') + goal.slice(offset);
}

function classifyParts(goal, parts, roles) {
  if (roles === undefined && parts.every(part => part.required)) roles = parts.map(() => 'goal');
  if (!Array.isArray(roles) || roles.length !== parts.length) invalidPlan('原文片段未逐项分类，未开始执行。');
  const mapped = parts.map(({ start, end, required }, i) => {
    const role = roles[i];
    if (!['goal', 'constraint', 'context'].includes(role)) invalidPlan(`总调度未正确分类片段 ${i + 1}，任务尚未派发。请重试或将交付物分行列出。`);
    if (required && role === 'constraint') invalidPlan('交付要求与规划约束冲突，未开始执行。');
    const source = goal.slice(start, end);
    if (role !== 'constraint' && /^(?:同时|另外|并且|并)?(?:请)?(?:不要|不可|不得|不能|禁止|严禁|无需|勿|不允许|do not\b|never\b)/i.test(source)) {
      invalidPlan(`原文片段 ${i + 1} 包含限制，须标为约束。`);
    }
    return { start, end, role: required ? 'goal' : role };
  });
  const count = mapped.filter(item => item.role === 'goal').length;
  if (!count) invalidPlan('片段分类缺少交付目标。');
  return count > 1 ? mapped : null;
}

function goalCount(plan) {
  return plan.goalLines?.length ?? plan.goalParts?.filter(item => item.role === 'goal').length ?? 0;
}

const MAX_GOALS_PER_STEP = 6;

function bindGoals(assignments, raw, count, enabledIds, coordinatorId, originalIds) {
  const unassigned = new Set(Array.from({ length: count }, (_, i) => i + 1));
  assignments.forEach((assignment, index) => {
    const { goalIds = [], reviewerId = coordinatorId, secondReviewerId } = raw[index];
    if (!Array.isArray(goalIds) || goalIds.length > MAX_GOALS_PER_STEP) invalidPlan(`第 ${index + 1} 步最多负责 ${MAX_GOALS_PER_STEP} 项清单目标。`);
    if (secondReviewerId !== undefined) {
      if (!goalIds.length || assignment.difficulty !== 'complex' || !enabledIds.has(secondReviewerId)
          || secondReviewerId === reviewerId || secondReviewerId === assignment.agentId) {
        invalidPlan(`第 ${index + 1} 步交叉复核仅限复杂目标，须指定两位不同且不负责执行的启用成员。`);
      }
      assignment.secondReviewerId = secondReviewerId;
    }
    if (!goalIds.length) return;
    const resolved = originalIds ? goalIds.map(id => originalIds.get(id)) : [...goalIds];
    for (const id of resolved) {
      if (!unassigned.delete(id)) invalidPlan(`第 ${index + 1} 步的目标编号重复或不存在。`);
    }
    if (assignment.agentId === reviewerId || !enabledIds.has(reviewerId)) {
      invalidPlan(`第 ${index + 1} 步须由本群另一位已启用的成员复核。`);
    }
    assignment.goalIds = resolved.sort((a, b) => a - b);
    assignment.reviewerId = reviewerId;
    assignment.acceptance ??= { files: [], checks: [], review: '' };
  });
  return [...unassigned];
}

// 汇总和分步原稿共用编号规则。编号外的结论不能跳过核对。
function sections(content, ids) {
  const parts = content.split(/^【目标 (\d+)】/gm);
  if (parts[0].trim()) return { gap: '汇总包含未标明目标的正文。' };
  const missing = new Set(ids);
  const byId = new Map();
  for (let i = 1; i < parts.length; i += 2) {
    const id = Number(parts[i]);
    if (String(id) !== parts[i] || !missing.delete(id)) return { gap: '汇总的目标编号重复或越界。' };
    const text = parts[i + 1].trim();
    if (!text) return { gap: `汇总中目标 ${id} 缺少正文。` };
    byId.set(id, text);
  }
  if (missing.size) return { gap: `汇总未覆盖目标 ${[...missing].join('、')}。` };
  return { byId };
}

function goalSources(content, ids) {
  if (typeof content !== 'string') return null;
  return ids.length === 1 && !/^【目标 \d+】/m.test(content)
    ? new Map([[ids[0], content.trim()]]) : sections(content, ids).byId ?? null;
}

function validRefs(refs = [], values = []) {
  return Array.isArray(refs) && refs.length <= values.length && new Set(refs).size === refs.length
    && refs.every(id => Number.isInteger(id) && id > 0 && id <= values.length);
}

function validOpinion(item, evidence, sources) {
  return typeof item?.passed === 'boolean' && typeof item.feedback === 'string'
    && item.feedback.trim() && item.feedback.length <= 120 && validRefs(item.fileRefs, evidence.verifiedFiles)
    && validRefs(item.checkRefs, evidence.exitCodes)
    && (sources === undefined || item.quote === undefined || (typeof item.quote === 'string' && item.quote.length <= 120
      && /[\p{L}\p{N}]/u.test(item.quote) && sources?.get(item.id)?.includes(item.quote)));
}

function goalVerdict(raw, ids, evidence = {}, sources, peers = []) {
  if (!Array.isArray(raw?.goals) || raw.goals.length !== ids.length) return null;
  const proposal = raw.replacement;
  if (Object.keys(raw).length !== (proposal ? 2 : 1)) return null;
  if (proposal && (Object.keys(proposal).length !== 1 || !peers.some(peer => peer.id === proposal.agentId))) return null;
  const goals = ids.map(id => raw.goals.find(item => item?.id === id));
  if (!goals.every(item => validOpinion(item, evidence, sources)
    && !(sources !== undefined && item.passed && item.gap === 'evidence'))) return null;
  const results = goals.map(({ id, passed, feedback, fileRefs, checkRefs, quote, gap }) => ({
    id, passed, feedback: feedback.trim(), ...(fileRefs?.length && { fileRefs }), ...(checkRefs?.length && { checkRefs }),
    ...(sources && quote && { quote }), ...(!passed && gap === 'evidence' && { gap })
  }));
  const verdict = summarizeGoals(results);
  if (proposal && verdict.passed) return null;
  if (proposal) verdict.replacementId = proposal.agentId;
  return verdict;
}

// 同一项连续未通过且复评人一致退回时才允许换人，纯证据争议不触发改派。
function stalledGoal(previous, current) {
  if (!Array.isArray(previous?.goals) || !Array.isArray(current?.goals)) return false;
  const failed = new Set(previous.goals.filter(item => item?.passed === false).map(item => item.id));
  return current.goals.some(goal => {
    if (goal?.passed !== false || !failed.has(goal.id)) return false;
    const votes = current.secondReviewerId ? goal.opinions : [goal];
    return Array.isArray(votes) && votes.length === (current.secondReviewerId ? 2 : 1)
      && votes.every(item => item?.id === goal.id && item.passed === false && item.gap !== 'evidence');
  });
}

function summarizeGoals(results) {
  const failed = results.filter(item => !item.passed);
  const feedback = failed.map(item => `目标 ${item.id} · ${item.feedback}`).join('\n');
  return { goals: results, passed: !failed.length, feedback, pending: failed.map(item => '目标 ' + item.id) };
}

function crossVerdict(first, second) {
  // 两份意见已分别按任务编号排序并核对过证据下标。
  return summarizeGoals(first.goals.map((a, index) => {
    const b = second.goals[index];
    const opinions = [a, b];
    const issues = opinions.filter(item => !item.passed).map(item => item.feedback);
    const feedback = (a.passed !== b.passed ? '复核分歧，需核实。' : '') + (issues.join('；') || a.feedback);
    const goal = { id: a.id, passed: a.passed && b.passed, feedback, opinions };
    for (const key of ['fileRefs', 'checkRefs']) {
      const refs = new Set(opinions.flatMap(item => item[key] ?? []));
      if (refs.size) goal[key] = [...refs];
    }
    return goal;
  }));
}

// 只提供对方引用且质疑人尚未引用的证据。双方说明与身份不转发。
function newEvidence(support, objection) {
  const evidence = {};
  if (support.quote && support.quote !== objection.quote) evidence.quote = support.quote;
  for (const key of ['fileRefs', 'checkRefs']) {
    const refs = support[key]?.filter(id => !objection[key]?.includes(id));
    if (refs?.length) evidence[key] = refs;
  }
  return Object.keys(evidence).length ? evidence : null;
}

function citesEvidence(opinion, offered) {
  return Boolean(offered && (opinion.quote || opinion.fileRefs?.length || opinion.checkRefs?.length)
    && (!opinion.quote || opinion.quote === offered.quote)
    && ['fileRefs', 'checkRefs'].every(key => !opinion[key] || opinion[key].every(id => offered[key]?.includes(id))));
}

function verifiedGoals(assignment, step) {
  const check = step.verification;
  if (check?.status !== 'passed' || check.reviewerId !== assignment.reviewerId || check.reviewerId === step.agentId
      || assignment.secondReviewerId !== check.secondReviewerId
      || !Array.isArray(check.goals) || check.goals.length !== assignment.goalIds.length) return false;
  const sources = assignment.secondReviewerId && goalSources(step.content, assignment.goalIds);
  return assignment.goalIds.every((id, i) => {
    const goal = check.goals[i];
    if (goal?.id !== id || goal.passed !== true) return false;
    if (!assignment.secondReviewerId) return true;
    if (!Array.isArray(goal.opinions) || goal.opinions.length !== 2) return false;
    return goal.opinions.every((item, position) => {
      if (item?.id !== id || item.passed !== true || !validOpinion(item, check, sources)) return false;
      const prior = item.prior;
      if (prior === undefined) return true;
      const other = goal.opinions[1 - position];
      return prior?.id === id && prior.passed === false && prior.gap === 'evidence' && validOpinion(prior, check, sources)
        && other?.passed === true && !other.prior && validOpinion(other, check, sources)
        && citesEvidence(item, newEvidence(other, prior));
    });
  });
}

module.exports = { goalLines, numberedGoal, proseParts, annotateParts, classifyParts, goalCount,
  invalidPlan, bindGoals, MAX_GOALS_PER_STEP, goalVerdict, crossVerdict, verifiedGoals,
  sections, goalSources, newEvidence, citesEvidence, stalledGoal };
