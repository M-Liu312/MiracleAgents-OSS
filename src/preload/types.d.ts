export type CatalogKind = 'skills' | 'plugins' | 'mcp' | 'cli';
export interface CatalogEntry { name: string; description: string; url: string }

export interface AppInfo {
  name: string;
  version: string;
  electron: string;
  node: string;
  platform: string;
  packaged: boolean;
  userData: string;
  resourcesPath: string;
}

export type ProjectMode = 'ask' | 'plan' | 'craft';
export type ReasoningEffort = 'low' | 'medium' | 'high' | 'max';
export type ModelProtocol = 'chat' | 'responses' | 'gemini';

export interface ModelLimits {
  contextWindow?: number;
  maxOutputTokens?: number;
}
export interface ModelRates {
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
}
export interface ModelPricing extends Partial<ModelRates> {
  limits?: ModelLimits;
  discoveredLimits?: ModelLimits;
  id: string;
  manualPricing?: ModelRates;
}

export interface ProviderConfig {
  id: string;
  label: string;
  kind: string;
  protocol: ModelProtocol;
  baseUrl: string;
  reasoningSupported: boolean;
  enabled: boolean;
  selectedModel: string;
  reasoningEffort: ReasoningEffort;
  models: ModelPricing[];
  availableModelIds?: string[];
  apiKeyConfigured: boolean;
  apiKeyUnavailable?: boolean;
  effortOptions: ReasoningEffort[];
  updatedAt?: string | null;
}

export interface PublicSettings {
  version: number;
  activeProviderId: string;
  providers: ProviderConfig[];
  model: {
    providerLabel: string;
    baseUrl: string;
    model: string;
    reasoningEffort: string;
    apiKeyConfigured: boolean;
  };
  ui: {
    zoom?: number;
    startMaximized?: boolean;
    spellcheck?: boolean;
    notifyCompletion?: boolean;
    sidebarPinned: boolean;
    sidebarWidth: number;
    inspectorOpen: boolean;
  };
  path: string;
}

export interface DirectChatResult {
  content: string;
  model: string;
  usage: Record<string, unknown> | null;
}

export interface UsageBudget {
  enabled: boolean;
  monthlyCostLimit: number | null;
  monthlyTokenLimit: number | null;
  warningRatio: number;
  hardStop: boolean;
}

export interface UsageBudgetStatus {
  warning: boolean;
  blocked: boolean;
  costRatio: number;
  tokenRatio: number;
  costBlocked: boolean;
  tokenBlocked: boolean;
  reasons: string[];
}

export interface UsageTotals {
  calls: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  cost: number;
  pricedCalls: number;
  unknownCalls: number;
  cacheInputTokens: number;
  cacheReportedCalls: number;
  cacheHitRatio: number | null;
}

export interface UsageRecord extends TeamAttemptIdentity {
  id: string;
  at: string;
  month: string;
  day: string;
  providerId: string;
  providerLabel: string;
  model: string;
  source: string;
  conversationId?: string;
  runId?: string;
  stepIndex?: number;
  cacheReported?: boolean;
  unknownUsage?: boolean;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  cost: number;
  priced: boolean;
  currency: 'CNY';
}

export interface UsageModelAggregate extends UsageTotals {
  providerId: string;
  providerLabel: string;
  model: string;
}

export interface UsageDailyAggregate {
  day: string;
  calls: number;
  totalTokens: number;
  cost: number;
}

export interface UsageSummary {
  month: string;
  budget: UsageBudget;
  budgetStatus: UsageBudgetStatus;
  totals: UsageTotals;
  reserved: { calls: number; cost: number; totalTokens: number };
  remaining: { cost: number | null; totalTokens: number | null };
  byModel: UsageModelAggregate[];
  byProvider: Array<{
    providerId: string;
    providerLabel: string;
    calls: number;
    totalTokens: number;
    cost: number;
  }>;
  daily: UsageDailyAggregate[];
  recent: UsageRecord[];
}

export interface AttachmentProgress {
  requestId: string;
  index: number;
  total: number;
  name: string;
  loaded: number;
  size: number;
}

export interface AttachmentDraft {
  id: string;
  name: string;
  size?: number;
  ext?: string;
  mimeType?: string;
  kind: 'image' | 'text' | 'file' | 'error';
  relativePath?: string;
  thumbnailDataUrl?: string;
  part?: number;
  partCount?: number;
  requiresPart?: boolean;
  error?: string;
}

export interface ProjectRunContext {
  mode?: ProjectMode;
  restored?: Array<{
    round: number; status: 'completed' | 'failed' | 'unknown' | 'invalid';
    action?: string; path?: string; exitCode?: number; validation?: Record<string, string | number>;
  }>;
  diagnostics?: {
    contextWindow?: number;
    estimatedWindow?: boolean;
    outputReserve?: number;
    inputTokens?: number;
    windowSource?: 'manual' | 'provider' | 'estimated';
    toolContext?: {
      toolRounds: number;
      summarizedRounds: number;
      originalTokens?: number;
      retry?: boolean;
      breakdown?: Record<'rules' | 'goal' | 'history' | 'attachments' | 'tools', number>;
      appendedPrefixTokens?: number;
      latestCompressed: boolean;
      compactCheckpoint: boolean;
      estimatedTokens: number;
      inputTokens: number;
      batch: {
        limit: number; maxToolRounds: number; batchSize: number;
        reason?: 'active' | 'next_batch' | 'hard_limit' | 'no_success' | 'failure_streak' | 'repeated_request' | 'unfinished';
      };
    }
  };
  historyCount?: number;
  history?: Array<{ index: number; role: string; contentLength: number }>;
  attachmentCount?: number;
  attachments?: Array<Pick<AttachmentDraft, 'id' | 'name' | 'kind' | 'size' | 'mimeType' | 'relativePath' | 'part' | 'partCount'>>;
  memoryCount?: number;
  memories?: Array<{ id: string; content: string }>;
  toolsEnabled?: boolean;
  toolActions?: string[];
  systemPromptPreview?: string;
  systemPromptTruncated?: boolean;
  capturedAt?: string;
}

export interface ProjectRunStep {
  id: string;
  type: 'model' | 'tool';
  round?: number;
  action?: string;
  label: string;
  args?: Record<string, unknown> | null;
  status: 'running' | 'completed' | 'failed' | 'canceled';
  startedAt?: string;
  endedAt?: string;
  durationMs?: number | null;
  code?: string | null;
  error?: string | null;
  outputPreview?: string;
  observation?: Record<string, unknown> | null;
}

export interface ProjectArtifact {
  id: string;
  type: 'file' | 'directory';
  action: string;
  name: string;
  path: string;
  size?: number | null;
  updatedAt?: string;
}

export type ProjectArtifactHit = Pick<ProjectArtifact, 'name' | 'path' | 'type'> & { conversationId: string };

export interface ProjectRunRecord {
  id: string;
  requestId: string;
  conversationId: string;
  assistantMessageId: string;
  status: 'running' | 'completed' | 'failed' | 'canceled';
  mode?: ProjectMode;
  providerId?: string | null;
  model?: string | null;
  reasoningEffort?: string | null;
  startedAt: string;
  endedAt?: string | null;
  durationMs?: number | null;
  taskUsage?: UsageTotals;
  lastUsage?: Record<string, unknown> | null;
  modelRounds?: number;
  toolRounds?: number;
  completedRounds?: number;
  reasoning?: string;
  usage?: Record<string, unknown> | null;
  error?: string | null;
  context?: ProjectRunContext | null;
  stepCount?: number;
  steps: ProjectRunStep[];
  artifacts: ProjectArtifact[];
}

export interface ChatMessage {
  id: string;
  unsent?: boolean;
  role: 'user' | 'assistant' | 'system';
  content: string;
  createdAt: string;
  mode?: ProjectMode;
  error?: boolean;
  canceled?: boolean;
  usage?: Record<string, unknown> | null;
  run?: ProjectRunRecord | null;
  providerId?: string | null;
  model?: string | null;
  reasoningEffort?: string | null;
  attachments?: AttachmentDraft[];
}

export interface ProjectWorkspace {
  id: string;
  name: string;
  path: string;
}

export interface ProjectConversation {
  codexEffort?: string | null;
  checkpoint?: {
    id: string;
    recovery: 'resume' | 'verify' | 'blocked';
    nativeModel?: string;
    completedRounds: number;
    maxToolRounds: number;
    currentBatch: number;
    pendingAction?: string;
    nextAction?: string;
    reason?: string;
    path?: string;
  } | null;
  id: string;
  projectId: string;
  title: string;
  mode: ProjectMode;
  providerId?: string | null;
  model?: string | null;
  reasoningEffort?: ReasoningEffort | null;
  pinned: boolean;
  createdAt: string;
  updatedAt: string;
  messageCount: number;
}

export interface ProjectMessagePage {
  messages: ChatMessage[];
  earlier: number;
  pageSize: number;
  artifacts?: ProjectArtifact[];
}

export interface ProjectTraceRef {
  conversationId: string;
  assistantMessageId: string;
  runId: string;
}

export interface ProjectTracePatch {
  offset: number;
  steps: ProjectRunStep[];
  modelRounds: number;
  toolRounds: number;
  completedRounds?: number;
  diagnostics?: ProjectRunContext['diagnostics'];
  lastUsage?: ProjectRunRecord['lastUsage'];
  taskUsage?: UsageTotals;
  artifact?: ProjectArtifact;
}

export type ModelWait = 'queued' | 'retry' | 'network';
export type ProjectWait = ModelWait | 'approval' | 'question';

export type ProjectChatEvent =
  | { type: 'wait-changed'; at: number; requestId: string; conversationId: string; assistantMessageId: string; wait: ProjectWait | null }
  | { type: 'started'; at: number; requestId: string; conversationId: string; userMessage: ChatMessage; assistantMessageId: string }
  | { type: 'run-ready'; at: number; requestId: string; conversationId: string; assistantMessageId: string; run: ProjectRunRecord }
  | { type: 'delta' | 'reasoning'; at: number; requestId: string; conversationId: string; assistantMessageId: string; delta: string; replace: boolean }
  | { type: 'run-updated' | 'tool-started' | 'tool-completed'; at: number; requestId: string; conversationId: string; assistantMessageId: string; patch: ProjectTracePatch }
  | { type: 'done'; at: number; requestId: string; conversationId: string; conversation: ProjectConversation }
  | { type: 'error' | 'canceled'; at: number; requestId: string; conversationId: string; error?: string };

export interface ProjectSendResult {
  ok: boolean;
  unsent?: boolean;
  inputTooLarge?: boolean;
  canceled?: boolean;
  requestId: string;
  conversation: ProjectConversation;
  message: ChatMessage;
  error?: string;
}

export interface TeamAgent {
  codexEffort?: string | null;
  capability?: 'routine' | 'standard' | 'advanced';
  id: string;
  builtin?: boolean;
  name: string;
  role: string;
  tags: string[];
  providerId?: string;
  model: string;
  reasoningEffort: string;
  skillIds?: string[];
  systemPrompt: string;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface TeamGroup {
  runCostLimit?: number | null;
  coordinatorId?: string;
  id: string;
  name: string;
  projectId: string;
  description: string;
  memberIds: string[];
  clearedThreadKeys?: string[];
  createdAt: string;
  updatedAt: string;
}

export interface TeamMessage {
  stepRevision?: number;
  id: string;
  runId?: string | null;
  role: 'user' | 'assistant' | 'system';
  agentId?: string | null;
  content: string;
  kind?: string;
  thread?: 'main' | 'agent' | string;
  threadKey?: string | null;
  stepIndex?: number | null;
  createdAt: string;
}

export interface TeamToolCall {
  action: string;
  peerName?: string;
  peerModel?: string;
  viaName?: string;
  viaModel?: string;
  consultationCalls?: number;
  decisionId?: number;
  reusedFrom?: number;
  sourceSteps?: number[];
  path?: string;
  status: 'running' | 'completed' | 'failed' | 'interrupted';
  code?: string | number | null;
  uncertain?: boolean;
  timedOut?: boolean;
  exitCode?: number;
  startedAt?: string;
  endedAt?: string;
}

export interface TeamRouteCost {
  provider?: string;
  model: string;
  referenceCost: number | null;
  estimate?: {
    samples: number;
    passed: number;
    cost: number;
    cacheHitRatio: number | null;
    reworkCost: number;
    consecutiveFailures: boolean;
  };
}

export interface TeamAssignment {
  goalIds?: number[];
  reviewerId?: string;
  secondReviewerId?: string;
  parentIndex?: number;
  childIndex?: number;
  agentId: string;
  task: string;
  dependsOn?: number[];
  difficulty?: 'simple' | 'standard' | 'complex';
  routing?: TeamRouteCost & {
    codexEffort?: string;
    id: string;
    provider: string;
    capability: NonNullable<TeamAgent['capability']>;
    reason: string;
    originalAgentId: string;
    alternative?: TeamRouteCost;
  };
}

export interface GoalOpinion {
  id: number;
  passed: boolean;
  feedback: string;
  quote?: string;
  gap?: 'evidence';
  prior?: Omit<GoalOpinion, 'prior'>;
  fileRefs?: number[];
  checkRefs?: number[];
}

export interface StepVerification {
  reviewerId?: string;
  reviewerName?: string;
  secondReviewerId?: string;
  secondReviewerName?: string;
  goals?: (GoalOpinion & { opinions?: [GoalOpinion, GoalOpinion] })[];
  status: 'checking' | 'passed' | 'failed' | 'unverified' | 'reworking';
  reason: string;
  feedback?: string;
  verifiedFiles?: string[];
  reviewedDocument?: { chars: number; digest: string };
  exitCodes?: Array<number | null>;
  pending?: string[];
}

export interface TeamAttemptIdentity {
  taskId?: string;
  attemptId?: string;
  attemptNo?: number;
}

export interface TeamStep extends TeamAssignment, TeamAttemptIdentity {
  waitForSources?: number[];
  replacement?: {
    rework: NonNullable<TeamStep['rework']>;
    verification?: StepVerification;
    draft: string;
    reason: string;
    startedAt: string;
    endedAt: string;
    callCount: number;
  };
  revision?: number;
  interruptedPhase?: 'queued' | 'work' | 'review' | 'rework';
  verification?: StepVerification;
  rework?: {
    agentId: string;
    agentName: string;
    model: string;
    reason: string;
    draft: string;
    upgraded: boolean;
    consultPeer?: string;
    first?: { draft: string; verification: StepVerification };
    verification: StepVerification;
  };
  toolRounds?: number;
  index: number;
  status: 'queued' | 'running' | 'completed' | 'failed' | 'canceled' | 'skipped';
  content?: string;
  error?: string | null;
  messageId?: string;
  toolCalls?: TeamToolCall[];
  activity?: string;
  wait?: ModelWait | null;
  startedAt?: string | null;
  endedAt?: string | null;
  errorCategory?: 'budget' | 'quota_exhausted' | 'rate_limited' | 'auth_error' | 'unavailable' | 'interrupted' | 'failed' | null;
}

type TeamUsagePhase = 'plan' | 'replan' | 'work' | 'consult' | 'review' | 'evidence' | 'rework' | 'summary' | 'delivery' | 'memory';

export interface TeamReservation extends TeamAttemptIdentity {
  callId?: string;
  phase?: TeamUsagePhase;
  agentId?: string;
  agentName?: string;
  stepIndex?: number;
  providerId: string;
  providerLabel: string;
  model: string;
  totalTokens: number;
  cost: number;
  priced: boolean;
}

export interface TeamRunUsage extends UsageTotals {
  byModel?: UsageModelAggregate[];
  byStep?: Array<UsageTotals & { stepIndex: number }>;
  reservedCost?: number;
  reservations?: TeamReservation[];
  byMember?: Array<UsageTotals & {
    agentId?: string;
    agentName?: string;
    models: string[];
    rework?: UsageTotals;
  }>;
  breakdown?: Array<Pick<UsageTotals, 'calls' | 'pricedCalls' | 'totalTokens' | 'cost'> & Partial<UsageTotals> & {
    phase?: TeamUsagePhase;
    agentId?: string;
    agentName?: string;
    providerId?: string;
    model: string;
  }>;
}

export interface TeamDecisionPreview {
  subject?: string;
  options: string[];
  version: number;
  blocked: string | null;
  checkpointKey: string;
  redoCount: number;
  refreshCount?: number;
  fileCount: number;
  id: number;
  stepIndex: number;
  question: string;
  answer: string;
  steps: {
    index: number;
    kind: 'direct' | 'downstream' | 'other';
    from?: number;
    via?: 'plan' | 'consult' | 'file';
    effects: Array<'fs.write' | 'fs.mkdir' | 'shell.exec' | 'mcp.call'>;
  }[];
}

export interface TeamRun {
  interruptedPhase?: 'planning' | 'running' | 'synthesizing';
  coordinatorId?: string;
  runCostLimit?: number | null;
  usage?: TeamRunUsage;
  id: string;
  groupId: string;
  goal: string;
  status: 'planning' | 'running' | 'paused' | 'synthesizing' | 'partial' | 'completed' | 'failed' | 'canceled';
  pauseRequested?: boolean;
  pauseReason?: string | null;
  plan: {
    summary: string;
    assignments: TeamAssignment[];
    fallbackReason?: string;
    goalLines?: number[];
    goalParts?: { start: number; end: number; role: 'goal' | 'context' | 'constraint' }[];
  } | null;
  steps: TeamStep[];
  finalMessageId?: string | null;
  error?: string | null;
  origin?: 'user' | 'automation' | string;
  automationId?: string | null;
  createdAt: string;
  updatedAt?: string;
  endedAt?: string | null;
}

export interface TeamHistoryStats {
  count: number;
  lastId?: string;
  hasResult?: boolean;
}

export interface TeamMessagePage {
  messages: TeamMessage[];
  earlier: number;
  pageSize: number;
  requestAt?: string;
}

export interface TeamSnapshot {
  agents: TeamAgent[];
  groups: TeamGroup[];
  messageStats: Record<string, {
    count: number;
    lastAt: number;
    main: TeamHistoryStats;
    threads: Record<string, TeamHistoryStats>;
  }>;
  runs: TeamRun[];
}

export type TeamEvent = TeamAttemptIdentity & TeamEventPayload;
type TeamEventPayload =
  | { type: 'run-started'; at: number; runId: string; groupId: string; userMessage: TeamMessage; run: TeamRun; resumed?: boolean }
  | { type: 'run-paused'; at: number; runId: string; groupId: string; run: TeamRun }
  | { type: 'run-usage'; at: number; runId: string; groupId: string; usage: TeamRunUsage }
  | { type: 'run-status'; at: number; runId: string; groupId: string; status: TeamRun['status'] }
  | { type: 'plan-ready'; at: number; runId: string; groupId: string; plan: TeamRun['plan']; steps: TeamStep[]; resumed?: boolean }
  | { type: 'step-delegated'; runId: string; groupId: string; stepIndex: number; agentName: string; parent: TeamStep; child: TeamStep; plan: TeamRun['plan'] }
  | { type: 'step-dependencies'; runId: string; groupId: string; stepIndex: number; agentName: string; step: TeamStep; plan: TeamRun['plan'] }
  | { type: 'step-reassigned'; runId: string; groupId: string; stepIndex: number; agentName: string; step: TeamStep; plan: TeamRun['plan'] }
  | { type: 'step-verification'; runId: string; groupId: string; stepIndex: number; agentId: string; agentName: string; verification: StepVerification; rework?: TeamStep['rework']; routing?: TeamStep['routing'] }
  | { type: 'step-started'; at: number; runId: string; groupId: string; stepIndex: number; agentId: string; agentName: string; task: string; dependsOn?: number[] }
  | { type: 'step-activity'; at?: number; runId: string; groupId: string; stepIndex: number; agentId: string; agentName: string; phase: string; label: string; wait?: ModelWait | null; toolCall?: TeamToolCall }
  | { type: 'agent-delta'; at: number; runId: string; groupId: string; stepIndex: number; agentId: string; agentName: string; content: string }
  | { type: 'tool-started'; at?: number; runId: string; groupId: string; stepIndex: number; agentId: string; agentName: string; toolCall: TeamToolCall }
  | { type: 'tool-completed'; at?: number; runId: string; groupId: string; stepIndex: number; agentId: string; agentName: string; toolCall: TeamToolCall }
  | { type: 'step-completed'; at: number; runId: string; groupId: string; stepIndex: number; agentId: string; agentName: string; message: TeamMessage; content: string }
  | { type: 'step-failed'; at: number; runId: string; groupId: string; stepIndex: number; agentId: string; agentName: string; error: string; errorCategory?: TeamStep['errorCategory'] }
  | { type: 'step-skipped'; at?: number; runId: string; groupId: string; stepIndex: number; agentId: string; agentName: string; error: string }
  | { type: 'step-canceled'; at?: number; runId: string; groupId: string; stepIndex: number; agentId: string; agentName: string; error: string }
  | { type: 'agent-message-started'; at?: number; groupId: string; runId?: string | null; stepIndex?: number | null; threadKey: string; agentId: string; agentName: string; userMessage: TeamMessage }
  | { type: 'agent-message-activity'; at?: number; groupId: string; runId?: string | null; stepIndex?: number | null; threadKey: string; agentId: string; agentName: string; phase: string; label: string; toolCall?: TeamToolCall | null }
  | { type: 'agent-message-delta'; at?: number; groupId: string; runId?: string | null; stepIndex?: number | null; threadKey: string; agentId: string; agentName: string; content: string }
  | { type: 'agent-message-completed'; at?: number; groupId: string; runId?: string | null; stepIndex?: number | null; threadKey: string; agentId: string; agentName: string; message: TeamMessage; content: string }
  | { type: 'agent-message-failed'; at?: number; groupId: string; runId?: string | null; stepIndex?: number | null; threadKey: string; agentId: string; agentName: string; message: TeamMessage; error: string }
  | { type: 'synthesis-started'; at: number; runId: string; groupId: string; agentId: string }
  | { type: 'synthesis-delta'; at: number; runId: string; groupId: string; agentId: string; content: string }
  | { type: 'run-completed' | 'run-partial'; at: number; runId: string; groupId: string; run: TeamRun; finalMessage: TeamMessage }
  | { type: 'run-failed' | 'run-canceled'; at: number; runId: string; groupId: string; run: TeamRun; message: TeamMessage; error?: string };

export interface MetaBotStatus {
  sourcePath: string;
  sourceExists: boolean;
  bundled?: boolean;
  version: string;
  envExists: boolean;
  adminTokenConfigured: boolean;
  bridgeSecretConfigured: boolean;
  bridgeUrl: string;
  coreUrl: string;
  bridge: { ok: boolean; status?: number; error?: string; body?: unknown };
  core: { ok: boolean; status?: number; error?: string; body?: unknown };
}

export interface SkillSummary {
  id: string;
  name: string;
  description: string;
  enabled: boolean;
  updatedAt: string;
  path: string;
  markdown: string;
}

export interface MemoryItem {
  id: string;
  scope: 'global' | 'agent';
  agentId?: string;
  content: string;
  tags: string[];
  source: string;
  groupId?: string | null;
  runId?: string | null;
  useCount: number;
  lastUsedAt?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface MemoryEvent {
  type: 'created' | 'updated' | 'deleted';
  source?: string;
  count?: number;
  at?: number;
}

export interface AutomationWorkflowNode {
  id?: string;
  title: string;
  detail?: string;
  kind?: 'trigger' | 'collect' | 'analyze' | 'execute' | 'check' | 'report' | 'task' | string;
}

export interface AutomationFeedback {
  onComplete?: boolean;
  onFailure?: boolean;
  notifyInGroup?: boolean;
  summaryInstruction?: string;
}

export interface AutomationPlan {
  name: string;
  goal?: string;
  enabled?: boolean;
  workflow?: AutomationWorkflowNode[];
  feedback?: AutomationFeedback;
  trigger: AutomationRule['trigger'];
  action: AutomationRule['action'];
}

export interface AutomationRule {
  id?: string;
  name: string;
  enabled: boolean;
  goal?: string;
  workflow?: AutomationWorkflowNode[];
  feedback?: AutomationFeedback;
  trigger: {
    type: 'manual' | 'interval' | 'startup' | 'team_run_completed';
    groupId?: string;
    scheduleMode?: 'interval' | 'daily';
    intervalMinutes?: number;
    at?: string;
    weekdays?: number[];
    keywords?: string[] | string;
  };
  action: {
    groupId: string;
    agentId?: string;
    providerId?: string;
    model?: string;
    reasoningEffort?: string;
    prompt: string;
  };
  lastRunAt?: string | null;
  nextRunAt?: string | null;
}

export interface AutomationRun {
  id: string;
  ruleId: string;
  ruleName: string;
  groupId: string;
  runId?: string | null;
  triggerType: string;
  status: 'completed' | 'failed' | string;
  error?: string | null;
  summary?: string | null;
  startedAt: string;
  finishedAt: string;
}

export interface AutomationActiveRun {
  ruleId: string;
  startedAt: string;
  triggerType: string;
  runId?: string | null;
}

export interface AutomationSnapshot {
  rules: AutomationRule[];
  runs: AutomationRun[];
  active?: AutomationActiveRun[];
}

export type PermissionLevel = 'sandbox' | 'scoped' | 'auto' | 'full';
export type FolderAccess = 'read' | 'write';

export interface PermissionFolder {
  id: string;
  name: string;
  path: string;
  access: FolderAccess;
  builtin?: boolean;
  createdAt?: string;
  updatedAt?: string;
}

export type CommandPolicy = 'confirm' | 'deny';
export type McpPolicy = 'confirm' | 'allow_readonly';

export interface PermissionSettings {
  level: PermissionLevel;
  folders: PermissionFolder[];
  commandAccess: CommandPolicy;
  mcpAccess: McpPolicy;
  sandboxDir: string;
  homeDir: string;
  updatedAt?: string;
}

export interface PermissionQueueSnapshot {
 revision: number;
 questionCount?: number;
 requests: PermissionRequest[];
}

export interface PermissionRequest {
  presentation?: { explicit?: boolean; descriptions?: string[]; allowOther?: boolean };
  preview?: {
    before: number; after: number; hidden?: boolean; truncated?: boolean; block?: boolean;
    rows?: { sign: '+' | '-'; line: number; text: string; ending: string }[];
  };
  id: string;
  createdAt: string;
  expiresAt?: string;
  kind?: 'file' | 'command' | 'mcp' | 'question';
  subject?: string;
  options?: string[];
  title?: string;
  targetPath: string;
  suggestedRoot?: string;
  sessionLabel?: string;
  allowSession?: boolean;
  runLabel?: string | null;
  runScope?: string | null;
  allowRun?: boolean;
  operation: string;
  requiredAccess: 'read' | 'write' | 'delete' | 'execute';
  reason: string;
  command?: string | null;
  cwd?: string | null;
  risk?: 'normal' | 'network' | 'high' | string | null;
  mcp?: {
    serverId: string;
    serverName: string;
    toolName: string;
    argumentsPreview?: string | null;
    readOnlyHint?: boolean;
    destructive?: boolean;
  } | null;
  context: {
    agentId?: string | null;
    codex?: boolean;
    groupId?: string;
    groupName?: string;
    agentName?: string;
    stepIndex?: number;
    attemptId?: string;
    taskId?: string | null;
    runId?: string | null;
    conversationId?: string | null;
  };
}

export interface FileEntry {
  name: string;
  path: string;
  isDirectory: boolean;
  isFile: boolean;
  size: number | null;
  updatedAt: string | null;
}

export interface McpServerConfig {
  id?: string;
  name: string;
  description?: string;
  transport?: 'stdio';
  command: string;
  args?: string[];
  argsText?: string;
  envConfigured?: boolean;
  enabled?: boolean;
  autoStart?: boolean;
}

export interface McpToolInfo {
  serverId: string;
  serverName: string;
  name: string;
  description: string;
  readOnlyHint?: boolean;
  destructive?: boolean;
}

export interface McpStatus {
  id: string;
  name: string;
  enabled: boolean;
  autoStart: boolean;
  status: 'stopped' | 'starting' | 'ready' | 'error' | string;
  toolCount: number;
  error?: string | null;
  pid?: number | null;
}

export interface McpListSnapshot {
  loadError?: string | null;
  servers: McpServerConfig[];
  statuses: McpStatus[];
  tools: McpToolInfo[];
}

export interface CommandResult {
  cleanupConfirmed?: boolean;
  error?: string;
  ok: boolean;
  command: string;
  cwd: string;
  code: number | null;
  signal?: string | null;
  timedOut: boolean;
  stdout: string;
  stderr: string;
  stdoutTruncated?: boolean;
  stderrTruncated?: boolean;
}

export type TeamMessageTarget = { groupId: string } & (
  | { scope: 'main'; threadKey?: never; runId?: never }
  | { scope: 'thread'; threadKey: string; runId?: string | null }
);

export type TeamMessageChange = { ok: true; removed: number; scope: 'main' | 'thread' }
  | { ok: false; error: string };

export type MetaBotControlResult = { ok: true; status: MetaBotStatus }
  | { ok: false; error: string; status?: MetaBotStatus | null };

export interface MaApi {
  app: { info: () => Promise<AppInfo> };
  catalog: { list: (kind: CatalogKind) => Promise<CatalogEntry[]> };
  settings: {
    get: () => Promise<PublicSettings>;
    update: (patch: unknown) => Promise<PublicSettings>;
  };
  providers: {
    setPricing: (input: { providerId: string; modelId: string; baseUrl: string; protocol: ModelProtocol; prices: ModelRates | null }) => Promise<PublicSettings>;
    save: (input: Partial<ProviderConfig> & { limits?: ModelLimits; apiKey?: string; makeActive?: boolean }) => Promise<PublicSettings>;
    activate: (providerId: string) => Promise<PublicSettings>;
    updateRuntime: (providerId: string, patch: { selectedModel?: string; reasoningEffort?: ReasoningEffort; enabled?: boolean }) => Promise<PublicSettings>;
    fetchModels: (providerId: string) => Promise<{ ok: boolean; models: string[]; provider: ProviderConfig }>;
  };
  model: { test: (payload?: { providerId?: string; model?: string; reasoningEffort?: ReasoningEffort }) => Promise<{ ok: boolean; latencyMs: number; providerId: string; protocol: ModelProtocol; model: string; content: string }> };
  usage: {
    summary: () => Promise<UsageSummary | null>;
    updateBudget: (patch: Partial<UsageBudget>) => Promise<UsageBudget>;
  };
  chat: { direct: (payload: unknown) => Promise<DirectChatResult> };
  attachments: {
    pick: (kind?: 'image' | 'file', options?: { requestId: string; conversationId?: string; remaining: number }) => Promise<AttachmentDraft[]>;
    cancel: (requestId: string) => Promise<boolean>;
    onProgress: (listener: (progress: AttachmentProgress) => void) => () => void;
    open: (relativePath: string) => Promise<{ ok: boolean; error?: string }>;
  };
  workspaces: {
    artifact: (input: { conversationId: string; artifactId: string; expectedPath: string; open: boolean }
      | { runId: string; stepIndex: number; fileIndex: number }) => Promise<void>;
    list: () => Promise<ProjectWorkspace[]>;
    pick: () => Promise<ProjectWorkspace | null>;
  };
  projectChat: {
    codexModels: () => Promise<{ models: Array<{ id: string; name: string; isDefault: boolean; effortOptions?: string[]; defaultReasoningEffort?: string }> }>;
    bind: (id: string, projectId: string) => Promise<ProjectConversation>;
    list: (projectId?: string) => Promise<ProjectConversation[]>;
    messages: (id: string, options?: { firstId?: string; beforeId?: string; all?: boolean }) => Promise<ProjectMessagePage>;
    steps: (ref: ProjectTraceRef) => Promise<ProjectRunStep[]>;
    step: (ref: ProjectTraceRef, stepId: string) => Promise<ProjectRunStep>;
    search: (text: string, projectId?: string) => Promise<string[]>;
    artifacts: (text: string, projectId?: string, offset?: number) => Promise<{ items: ProjectArtifactHit[]; nextOffset: number | null }>;
    create: (input?: { title?: string; projectId?: string; mode?: ProjectMode; providerId?: string; model?: string; reasoningEffort?: ReasoningEffort; codexEffort?: string | null }) => Promise<ProjectConversation>;
    rename: (id: string, title: string) => Promise<ProjectConversation>;
    update: (id: string, patch: { title?: string; mode?: ProjectMode; pinned?: boolean; providerId?: string | null; model?: string | null; reasoningEffort?: ReasoningEffort | null; codexEffort?: string | null }) => Promise<ProjectConversation>;
    remove: (id: string) => Promise<{ ok: boolean; id: string }>;
    send: (payload: { conversationId: string; text: string; requestId: string; resumeId?: string; codexResume?: boolean; codexEffort?: string | null; previewWrites?: boolean; mode?: ProjectMode; providerId?: string; model?: string; reasoningEffort?: ReasoningEffort; attachments?: AttachmentDraft[] }) => Promise<ProjectSendResult>;
    cancel: (requestId: string) => Promise<{ ok: boolean; error?: string }>;
    onEvent: (listener: (event: ProjectChatEvent) => void) => () => void;
  };
  team: {
    snapshot: () => Promise<TeamSnapshot>;
    delivery: (groupId: string, runId: string) => Promise<string | null>;
    messages: (groupId: string, threadKey: string | null, options?: {
      beforeId?: string; firstId?: string; all?: boolean
    }) => Promise<TeamMessagePage>;
    saveAgent: (agent: Partial<TeamAgent> & { joinGroupId?: string }) => Promise<TeamAgent>;
    deleteAgent: (id: string) => Promise<{ ok: boolean; id: string }>;
    saveGroup: (group: Partial<TeamGroup>) => Promise<TeamGroup>;
    deleteGroup: (id: string) => Promise<{ ok: boolean; id: string }>;
    send: (payload: { groupId: string; text: string; runCostLimit?: number | null; shareReviewDocuments?: boolean }) => Promise<{ ok: boolean; runId?: string; partial?: boolean; paused?: boolean; canceled?: boolean; finalContent?: string; error?: string }>;
    pause: (runId: string) => Promise<{ ok: boolean; error?: string }>;
    previewDecision: (runId: string, id: number) => Promise<TeamDecisionPreview>;
    reviseDecision: (payload: {runId: string; id: number; checkpointKey: string; answer: string}) =>
      Promise<{version: number; requeued: number[]}>;
    resume: (runId: string) => Promise<{ ok: boolean; partial?: boolean; paused?: boolean; canceled?: boolean; error?: string }>;
    agentSend: (payload: {
      groupId: string;
      agentId: string;
      text: string;
      runId?: string | null;
      stepIndex?: number | null;
      threadKey?: string | null;
    }) => Promise<{ ok: boolean; content?: string; error?: string; message?: TeamMessage }>;
    cancel: (runId: string) => Promise<{ ok: boolean; error?: string }>;
    cancelStep: (runId: string, stepIndex: number, attemptId: string) => Promise<{ ok: boolean; error?: string }>;
    deleteRun: (runId: string) => Promise<{ ok: boolean; id?: string; error?: string }>;
    clearMessages: (payload: TeamMessageTarget) => Promise<TeamMessageChange>;
    deleteMessages: (payload: TeamMessageTarget & { ids: string[] }) => Promise<TeamMessageChange>;
    onEvent: (listener: (event: TeamEvent) => void) => () => void;
  };
  skills: {
    list: () => Promise<SkillSummary[]>;
    create: (input: { name: string; description?: string }) => Promise<SkillSummary>;
    save: (id: string, markdown: string) => Promise<SkillSummary>;
    toggle: (id: string, enabled: boolean) => Promise<SkillSummary>;
    remove: (id: string) => Promise<{ ok: boolean; id: string }>;
    importDir: (source?: 'local' | 'codex') => Promise<{ ok: boolean; canceled?: boolean; skill?: SkillSummary }>;
    openDir: () => Promise<{ ok: boolean; error?: string }>;
  };
  memories: {
    settings: () => Promise<{ autoExtract: boolean }>;
    list: (params?: { agentId?: string; scope?: 'global' | 'agent' }) => Promise<MemoryItem[]>;
    save: (input: Partial<MemoryItem>) => Promise<MemoryItem>;
    remove: (id: string) => Promise<{ ok: boolean; id: string }>;
    setAutoExtract: (enabled: boolean) => Promise<{ autoExtract: boolean }>;
    onEvent: (listener: (event: MemoryEvent) => void) => (() => void) | undefined;
  };
  automations: {
    list: () => Promise<AutomationSnapshot>;
    plan: (input: {
      text: string;
      groupId?: string;
      agentId?: string;
      plannerProviderId?: string;
      plannerModel?: string;
      plannerReasoningEffort?: string;
    }) => Promise<AutomationPlan>;
    save: (rule: Partial<AutomationRule>) => Promise<AutomationRule>;
    remove: (id: string) => Promise<{ ok: boolean; id: string }>;
    run: (id: string) => Promise<{ ok: boolean; error?: string; runId?: string }>;
    onEvent?: (listener: (event: { type: string; [key: string]: unknown }) => void) => () => void;
  };
  permissions: {
    get: () => Promise<PermissionSettings>;
    setLevel: (level: PermissionLevel) => Promise<PermissionSettings>;
    setToolPolicies: (patch: { commandAccess?: CommandPolicy; mcpAccess?: McpPolicy }) => Promise<PermissionSettings>;
    addFolder: (input?: {
      path?: string;
      access?: FolderAccess;
      allowRoot?: boolean;
    }) => Promise<{
      ok: boolean;
      canceled?: boolean;
      folder?: PermissionFolder;
      error?: string;
      code?: string;
      path?: string | null;
    }>;
    updateFolder: (id: string, patch: { access?: FolderAccess; name?: string }) => Promise<PermissionFolder>;
    removeFolder: (id: string) => Promise<{ ok: boolean; id: string }>;
    openSandbox: () => Promise<{ ok: boolean; error?: string }>;
    check: (payload: { path: string; operation: string; context?: Record<string, unknown> }) => Promise<{ allowed: boolean; code: string; reason?: string }>;
    resolve: (id: string, result: {
      approved: boolean; choice?: number; answer?: string;
      replies?: Array<{ id: string; choice?: number; answer?: string }>;
      remember?: 'once' | 'run' | 'session'; rootPath?: string; sessionScope?: 'tool' | 'server';
    }) => Promise<{ ok: boolean; approved?: boolean; error?: string }>;
    pending: () => Promise<PermissionQueueSnapshot>;
    onPendingChanged: (listener: (snapshot: PermissionQueueSnapshot) => void) => () => void;
    onRequest: (listener: (request: PermissionRequest) => void) => () => void;
  };
  files: {
    list: (path: string, context?: Record<string, unknown>) => Promise<{ path: string; items: FileEntry[] }>;
    readText: (path: string, context?: Record<string, unknown>) => Promise<{ path: string; content: string; size: number }>;
    writeText: (path: string, content: string, context?: Record<string, unknown>) => Promise<{ ok: boolean; path: string; size: number }>;
    mkdir: (path: string, context?: Record<string, unknown>) => Promise<{ ok: boolean; path: string }>;
  };
  shellTools: {
    execute: (payload: { command: string; cwd?: string; timeoutMs?: number; context?: Record<string, unknown> }) => Promise<CommandResult>;
  };
  mcp: {
    list: () => Promise<McpListSnapshot>;
    save: (server: McpServerConfig & { envText?: string }) => Promise<McpServerConfig>;
    remove: (id: string) => Promise<{ ok: boolean; id: string }>;
    start: (id: string) => Promise<{ id: string; status: string; tools: unknown[] }>;
    stop: (id: string) => Promise<{ ok: boolean }>;
    test: (id: string) => Promise<{ ok: boolean; id: string; status: string; tools: unknown[] }>;
    call: (payload: { serverId?: string; server?: string; toolName?: string; tool?: string; arguments?: Record<string, unknown>; context?: Record<string, unknown> }) => Promise<{ ok: boolean; text: string; isError?: boolean }>;
    onEvent: (listener: (event: unknown) => void) => () => void;
  };
  metabot: {
    status: () => Promise<MetaBotStatus>;
    start: () => Promise<MetaBotControlResult>;
    stop: () => Promise<MetaBotControlResult>;
    restartBridge: () => Promise<MetaBotControlResult>;
  };
  shell: {
    openPath: (path: string) => Promise<{ ok: boolean; error?: string }>;
    openExternal: (url: string) => Promise<{ ok: boolean }>;
  };
}

declare global {
  interface Window {
    ma: MaApi;
  }
}

export {};
