'use strict';

const {
 resolveContextBudget,
 estimateMessageTokens,
 estimateMessagesTokens,
 contextBudgetError
} = require('./context-budget');
const { fingerprint } = require('./craft-checkpoint');

// 保持现有项目对话的历史范围上限；先筛选消息，再读取附件。
const MAX_HISTORY_MESSAGES =30;
const MAX_HISTORY_IMAGES =6;
const MAX_HISTORY_IMAGE_BYTES =24 *1024 *1024;

function checkCancellation(signal) {
 if (signal?.aborted) {
 throw Object.assign(new Error('项目上下文准备已取消。'), {
 code: 'CHAT_ABORTED', retryable: false
 });
 }
}

function messageText(message) {
 return String(message?.content ?? '').trim();
}

function attachmentsOf(message) {
 return Array.isArray(message?.attachments) ? message.attachments : [];
}

function isValidAssistant(message) {
 return message?.role === 'assistant'
 && !message.error && !message.canceled
 && (!message.run?.status || message.run.status === 'completed')
 && Boolean(messageText(message));
}

//以已落库的当前用户消息为截止点，避免异步处理期间混入后续请求。
// 历史问答以轮为单位选入，不把失败或被取消的回答作为已完成证据。
function collectProjectTurns(messages, currentMessage) {
 if (!Array.isArray(messages) || currentMessage?.role !== 'user') {
 throw new TypeError('项目历史或当前用户消息无效。');
 }
 const end = messages.findLastIndex(item => item === currentMessage
 || (currentMessage.id && item?.id === currentMessage.id && item?.role === 'user'));
 if (end <0) throw new Error('当前用户消息未出现在项目历史中。');

 const turns = [];
 let current = null;
 const start = Math.max(0, end - MAX_HISTORY_MESSAGES +1);
 for (let index = start; index <= end; index +=1) {
 const message = messages[index];
 if (message?.role === 'user') {
 if (message.unsent) {
 current = null;
 continue;
 }
 current = { user: message, answers: [] };
 turns.push(current);
 } else if (current && isValidAssistant(message)) {
 current.answers.push({ role: 'assistant', content: message.content });
 }
 }
 return turns;
}

function imageCost(message) {
 let count =0;
 let bytes =0;
 for (const item of attachmentsOf(message)) {
 if (item?.kind !== 'image') continue;
 if (count >= MAX_HISTORY_IMAGES) break;
 count +=1;
 const size = Number(item.size);
 // 不用来源不明的零大小声明放宽旧图片读取限制。
 bytes += Number.isSafeInteger(size) && size >0 ? size : MAX_HISTORY_IMAGE_BYTES;
 }
 return { count, bytes };
}

function minimalTurnCost(turn, budget) {
 const text = messageText(turn.user);
 const content = text ? [{ type: 'text', text }] : [];
 const { count } = imageCost(turn.user);
 for (let index =0; index < count; index +=1) content.push({ type: 'image' });
 return estimateMessageTokens({ role: 'user', content }, budget)
 + estimateMessagesTokens(turn.answers, budget);
}

async function materializeTurn(turn, attachmentStore, signal, budget, availableTokens, attachmentTextCosts, verifyContent) {
 checkCancellation(signal);
 const text = messageText(turn.user);
 const attachments = attachmentsOf(turn.user);
 let content;
 if (!attachments.length) {
 content = [{ type: 'text', text }];
 } else {
 const answerCost = estimateMessagesTokens(turn.answers, budget);
 content = await attachmentStore.buildUserContent(turn.user, {
 signal,
 budget,
 verifyContent,
 maxMessageTokens: Math.max(0, availableTokens - answerCost)
 });
 }
 checkCancellation(signal);
 const user = { role: 'user', content };
 if (attachments.length) {
   // 以同一消息去掉附件后的成本为基准。只在本次请求内按对象关联，不修改模型输入。
   const plain = { role: 'user', content: text ? [{ type: 'text', text }] : [] };
   attachmentTextCosts.set(user, estimateMessageTokens(plain, budget));
 }
 return [user, ...turn.answers];
}

async function prepareProjectHistory({
 messages,
 currentMessage,
 systemMessages = [],
 attachmentStore,
 preserveUserText = false,
 previousAttachments,
 config = {},
 maxTokens,
 signal,
 budget = resolveContextBudget(config, { maxTokens })
}) {
 checkCancellation(signal);
 if (!Number.isSafeInteger(budget?.inputTokens) || budget.inputTokens <0) {
 throw new TypeError('项目输入预算无效。');
 }
 const turns = collectProjectTurns(messages, currentMessage);
 const latest = turns.pop();
 if (!latest || (!messageText(latest.user) && !attachmentsOf(latest.user).length)) {
 throw new Error('当前用户消息不能为空。');
 }

 // Craft 的任务边界为项目会话。30 条窗口之前仅保留用户原文，不重读旧附件。
 const requiredTexts = new Map();
 const priorText = new Map();
 const prefix = [];
 if (preserveUserText) {
   const end = messages.indexOf(latest.user);
   const start = Math.max(0, end - MAX_HISTORY_MESSAGES + 1);
   for (let index = 0; index < end; index++) {
     const item = messages[index];
     if (item?.role !== 'user' || item.unsent || !messageText(item)) continue;
     const plain = { role: 'user', content: messageText(item) };
     if (index < start) {
       prefix.push(plain);
       requiredTexts.set(plain, plain);
     } else priorText.set(item, plain);
   }
 }
 const historyCost = estimateMessagesTokens([...prefix, ...priorText.values()], budget);
 const systemCost = estimateMessagesTokens(systemMessages, budget);
 const reserved = systemCost + historyCost;
 const minimum = reserved + minimalTurnCost(latest, budget);
 if (minimum > budget.inputTokens) {
 throw contextBudgetError(minimum, budget.inputTokens, {
   rules: systemCost, history: historyCost, goal: minimum - reserved
 });
 }

 // 当前要求和系统指令不得静默截断。附件实际展开后再次校验。
 const attachmentTextCosts = new WeakMap();
 const current = await materializeTurn(latest, attachmentStore, signal, budget,
 budget.inputTokens - reserved, attachmentTextCosts, previousAttachments !== undefined);
 let usedTokens = reserved + estimateMessagesTokens(current, budget);
 if (usedTokens > budget.inputTokens) {
 throw contextBudgetError(usedTokens, budget.inputTokens, {
   rules: systemCost, history: historyCost, goal: usedTokens - reserved
 });
 }

 const selected = [current];
 const previous = previousAttachments && new Map(previousAttachments);
 const historyAttachments = [];
 const latestImages = imageCost(latest.user);
 let imageCount = latestImages.count;
 let imageBytes = latestImages.bytes;
 let omittedTurns =0;
 let skippedAttachmentReads =0;
 let historyTimedOut = false;

 for (let index = turns.length -1; index >=0; index -=1) {
 checkCancellation(signal);
 const turn = turns[index];
 const attachments = attachmentsOf(turn.user);
 const images = imageCost(turn.user);
 const plain = priorText.get(turn.user);
 const credit = estimateMessageTokens(plain, budget);
 const available = budget.inputTokens - usedTokens + credit;
 function retainTextOnly() {
   omittedTurns += 1;
   if (!plain) return;
   selected.push([plain]);
   requiredTexts.set(plain, plain);
 }
 const exceedsImages = images.count >0 && (
 imageCount + images.count > MAX_HISTORY_IMAGES
 || imageBytes + images.bytes > MAX_HISTORY_IMAGE_BYTES
 );
 if ((!messageText(turn.user) && !attachments.length)
 || (attachments.length && (historyTimedOut || (previous && !previous.has(turn.user.id))))
 || exceedsImages || minimalTurnCost(turn, budget) > available) {
 retainTextOnly();
 skippedAttachmentReads += attachments.length;
 continue;
 }

 let materialized;
 try {
 materialized = await materializeTurn(turn, attachmentStore, signal, budget, available, attachmentTextCosts, Boolean(previous));
 } catch (error) {
 checkCancellation(signal);
 if (error?.code === 'ATTACHMENT_TIMEOUT') historyTimedOut = true;
 else if (!['CONTEXT_BUDGET_EXCEEDED', 'ATTACHMENT_CHANGED'].includes(error?.code)) throw error;
 retainTextOnly();
 continue;
 }
 const cost = estimateMessagesTokens(materialized, budget);
 if (cost > available) {
 retainTextOnly();
 continue;
 }
 if (preserveUserText && attachments.length) {
   // 按实际选中的附件分段和对应回答比对，避免把新内容配给旧回答。
   const digest = fingerprint(materialized);
   if (previous && previous.get(turn.user.id) !== digest) {
     retainTextOnly();
     continue;
   }
   historyAttachments.push([turn.user.id, digest]);
 }
 selected.push(materialized);
 if (plain) requiredTexts.set(materialized[0], plain);
 imageCount += images.count;
 imageBytes += images.bytes;
 usedTokens += cost - credit;
 }

 checkCancellation(signal);
 const history = [...prefix, ...selected.reverse().flat()];
 return {
 history,
 historyAttachments,
 requiredTexts,
 attachmentTextCosts,
 budget,
 diagnostics: {
 estimatedWindow: budget.estimatedWindow,
 windowSource: config.windowSource,
 contextWindow: budget.contextWindow,
 inputTokens: budget.inputTokens,
 outputReserve: budget.outputReserve,
 estimatedTokens: usedTokens,
 remainingTokens: budget.inputTokens - usedTokens,
 retainedTurns: selected.length,
 omittedTurns,
 protectedUserTexts: requiredTexts.size,
 skippedAttachmentReads
 }
 };
}

module.exports = {
 MAX_HISTORY_MESSAGES,
 MAX_HISTORY_IMAGES,
 MAX_HISTORY_IMAGE_BYTES,
 collectProjectTurns,
 prepareProjectHistory
};
