import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { confirmAction, Modal } from '../../shared/ui/ActionDialog';
import { skipToken, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { createPortal } from 'react-dom';
import { useStore, type StoreApi } from 'zustand';
import { useLocation, useNavigate, useOutletContext } from 'react-router-dom';
import type { ProjectLayout } from '../../app/AppShell';
import { getIpc } from '../../shared/ipc';
import { CODEX, codexEfforts, effortLabel, useCodexModels } from '../models/useCodexModels';
import { formatUsageCost, formatHitRatio } from '../../shared/lib/usage';
import { isSubmitKey, switchSegment } from '../../shared/lib/keyboard';
import { Icon, MiracleMark } from '../../shared/ui/Icon';
import { useLiquidGlass } from '../../shared/hooks/useLiquidGlass';
import { useWorkspaces } from '../../shared/ui/WorkspaceField';
import { WorkspaceDialog } from './WorkspaceDialog';
import { ArtifactResults } from './ArtifactResults';
import { CONVERSATIONS_KEY, useProjectStream } from './useProjectStream';
import { useAttachmentDraft } from './useAttachmentDraft';
import { formatTime } from '../../shared/lib/format';
import { draftKeys, useDraftStore } from '../../shared/store/draft-store';
import { StatusPill } from '../../shared/ui/Card';
import { AutoTextarea } from '../../shared/ui/AutoTextarea';
import { ColumnResizer } from '../../shared/ui/ResizablePanels';
import { MarkdownText } from '../../shared/ui/MarkdownText';
import { readHistoryStart, useStickToBottom } from '../../shared/hooks/useStickToBottom';
import { ContextUsage, ProjectArtifactList, ProjectRunTrace, formatRunDuration, formatUsageTokens, liveStatus } from './ProjectRunTrace';
import type { AttachmentDraft, AttachmentProgress, ChatMessage, ProjectArtifact, ProjectArtifactHit, ProjectConversation, ProjectMessagePage, ProjectMode, ProviderConfig, ReasoningEffort } from '../../../../preload/types';

const ACTIVE_CONVERSATION_STORAGE_KEY = 'ma.active_project_conversation_v1';
const PROJECT_SCOPE_KEY = 'ma.project_scope_v1';
const selectionKey = (scope: string) => scope ? ACTIVE_CONVERSATION_STORAGE_KEY + ':' + scope : ACTIVE_CONVERSATION_STORAGE_KEY;
const listKey = (scope: string) => [...CONVERSATIONS_KEY, 'list', scope];

function readPreference(key: string) {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

type InspectorTab = 'run' | 'context' | 'artifacts';
const sidebarViews = [['tasks', '任务'], ['artifacts', '产物'], ['pending', '待处理']] as const;
type SidebarView = typeof sidebarViews[number][0];

const MODES: Array<{ id: ProjectMode; hint: string }> = [
  { id: 'ask', hint: '只读分析' },
  { id: 'plan', hint: '只读，先制定方案' },
  { id: 'craft', hint: '按授权修改文件、执行命令' }
];

const SUGGESTIONS = {
  ask: [
    ['提炼要点', '请把下面的材料整理成三条核心结论，并列出还需要确认的信息。'],
    ['比较方案', '请比较以下方案的成本、周期和维护难度，并给出选择建议。'],
    ['检查风险', '请分析以下计划的主要风险，按影响程度排序并说明依据。']
  ],
  plan: [
    ['拆解任务', '请把这个目标拆分成可独立验收的步骤，标出依赖和里程碑。'],
    ['规划重构', '请分析现有模块的结构，制定分阶段重构计划，说明验证与回滚方式。'],
    ['准备发布', '请为本次版本发布制定测试、备份、灰度和回退计划。']
  ],
  craft: [
    ['修复问题', '请在授权目录内定位问题，实施最小修改并运行相关测试。'],
    ['撰写文档', '请根据提供的材料编写项目说明，并在指定目录保存为 Markdown 文件。'],
    ['制作工具', '请在指定目录创建一个可以离线使用的单文件 HTML 工具。需求如下。']
  ]
} as const;

const modeIcon = { ask: 'tasks', plan: 'plan', craft: 'craft' } as const;

const MODE_LABEL: Record<ProjectMode, string> = {
  ask: '问答',
  plan: '规划',
  craft: '执行'
};

const API_EFFORTS: ReasoningEffort[] = ['low', 'medium', 'high', 'max'];

interface ModelSelection {
  providerId: string;
  model: string;
  reasoningEffort?: ReasoningEffort;
  codexEffort?: string | null;
}

function formatAttachmentSize(size?: number) {
  if (!size || size <= 0) return '';
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / 1024 / 1024).toFixed(1)} MB`;
}

function attachmentSummary(item: AttachmentDraft) {
  if (item.kind === 'error') return item.error;
  const size = formatAttachmentSize(item.size) || item.mimeType;
  return item.part ? `第 ${item.part}/${item.partCount} 段 · 原件 ${size}` : size;
}

function ImportProgress({ source, canceling, cancelFailed, cancel }: {
  source: StoreApi<AttachmentProgress | null>;
  canceling?: boolean;
  cancelFailed?: boolean;
  cancel: () => Promise<void>;
}) {
  const progress = useStore(source);
  const copied = progress ? progress.index + (progress.size ? progress.loaded / progress.size : 1) : undefined;
  return (
    <div className="attachment-progress">
      <span role="status" title={progress?.name}>
        {canceling ? '正在取消…' : cancelFailed ? '取消失败，请重试' : progress
          ? `${progress.index + 1}/${progress.total} · ${progress.name}` : '选择附件…'}
      </span>
      <progress aria-label="整批附件复制进度" max={progress?.total ?? 1} value={copied} />
      <button type="button" onClick={() => void cancel()} disabled={canceling} aria-label="取消导入">取消</button>
    </div>
  );
}

function ComposerAddMenu({
  disabled,
  picking,
  onPick
}: {
  disabled: boolean;
  picking: boolean;
  onPick: (kind: 'file' | 'image') => void;
}) {
  const [open, setOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  const popover = useLiquidGlass<HTMLDivElement>(open);

  useEffect(() => {
    if (!open) return;
    const handlePointerDown = (event: PointerEvent) => {
      if (!menuRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setOpen(false);
        menuRef.current?.querySelector('button')?.focus();
      }
    };
    document.addEventListener('pointerdown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [open]);

  const choose = (kind: 'file' | 'image') => {
    setOpen(false);
    onPick(kind);
  };

  return (
    <div className="add-input-menu" ref={menuRef} onBlur={event => {
      if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false);
    }}>
      <button
        type="button"
        className={`add-menu-trigger icon-button ${open ? 'active' : ''}`}
        title="添加文件或图片"
        aria-label="添加外部输入"
        aria-expanded={open}
        disabled={disabled}
        onClick={() => setOpen(current => !current)}
      >
        <Icon name="plus" size={18} />
      </button>
      {open && (
        <div ref={popover} className="add-menu-popover" role="group" aria-label="添加外部输入">
          <button type="button" disabled={picking} onClick={() => choose('file')}>
            <span className="add-menu-icon"><Icon name="file" /></span>
            添加文件
          </button>
          <button type="button" disabled={picking} title="需使用支持图片的模型" onClick={() => choose('image')}>
            <span className="add-menu-icon"><Icon name="photo" /></span>
            添加图片
          </button>
        </div>
      )}
    </div>
  );
}

function ConversationRenameDialog({
  conversation,
  saving,
  error,
  onClose,
  onSubmit
}: {
  conversation: ProjectConversation;
  saving: boolean;
  error?: string;
  onClose: () => void;
  onSubmit: (title: string) => void;
}) {
  const [title, setTitle] = useState(conversation.title);
  const titleInput = useRef<HTMLInputElement>(null);
  useLayoutEffect(() => { titleInput.current?.select(); }, []);
  const trimmedTitle = title.trim();
  const unchanged = trimmedTitle === conversation.title;
  const canSave = Boolean(trimmedTitle && !unchanged && !saving);

  const submit = () => {
    if (!canSave) return;
    onSubmit(trimmedTitle);
  };

  return (
    <Modal className="agent-modal conversation-rename-modal" initialFocus="input"
      aria-labelledby="conversation-rename-title"
      onPointerDown={event => {
        if (event.target !== event.currentTarget || saving) return;
        const { left, top, right, bottom } = event.currentTarget.getBoundingClientRect();
        if (event.clientX < left || event.clientX > right || event.clientY < top || event.clientY > bottom) onClose();
      }}
      dismiss={() => { if (!saving) onClose(); }}>
        <header>
          <h2 id="conversation-rename-title">重命名任务</h2>
          <button type="button" onClick={onClose} disabled={saving} aria-label="关闭"><Icon name="close" size={16} /></button>
        </header>
        <div className="agent-form">
          <label className="form-wide">
            <span>任务名称</span>
            <input
              ref={titleInput}
              value={title}
              maxLength={80}
              onChange={event => setTitle(event.target.value)}
              placeholder="输入新的任务名称"
              onKeyDown={event => {
                if (isSubmitKey(event)) {
                  event.preventDefault();
                  submit();
                }
              }}
            />
          </label>
          {error && <div className="inline-error form-wide">{error}</div>}
        </div>
        <footer>
          <div className="spacer" />
          <button type="button" onClick={onClose} disabled={saving}>取消</button>
          <button type="button" className="primary" onClick={submit} disabled={!canSave}>
            {saving ? '保存中…' : '保存'}
          </button>
        </footer>
    </Modal>
  );
}

const historyKey = (item: ProjectConversation) => ['project-messages', item.id, item.messageCount] as const;
const matchingIds = (ids: string[]) => new Set(ids);

const ProjectHistory = memo(function ProjectHistory({ item, page }: {
  item: ProjectConversation; page: ProjectMessagePage
}) {
  const queryClient = useQueryClient();
  const anchor = useRef<{ element: HTMLElement; top: number } | null>(null);
  const earlier = useMutation({
    gcTime: 0,
    mutationFn: ({ all }: { button: HTMLButtonElement; all: boolean }) =>
      getIpc().projectChat.messages(item.id, { beforeId: page.messages[0].id, all }),
    onSuccess: (previous, { button }) => {
      if (!button.isConnected) return;
      const element = button.closest('.message-list')?.querySelector<HTMLElement>('[data-message-id]');
      if (!element) return;
      anchor.current = { element, top: element.getBoundingClientRect().top };
      queryClient.setQueryData<ProjectMessagePage>(historyKey(item), current =>
        current && current.messages[0]?.id === element.dataset.messageId
          && current.earlier === previous.earlier + previous.messages.length
          ? { ...current, earlier: previous.earlier, messages: [...previous.messages, ...current.messages] }
          : current);
    }
  });

  useLayoutEffect(() => {
    const saved = anchor.current;
    if (!saved) return;
    const scroll = saved.element.closest('.message-scroll');
    if (scroll) scroll.scrollTop += saved.element.getBoundingClientRect().top - saved.top;
    anchor.current = null;
  }, [page.earlier]);

  return (
    <>
      {page.earlier > 0 && (
        <div className="history-earlier">
          <button disabled={earlier.isPending} onClick={event => earlier.mutate({ button: event.currentTarget, all: false })}>
            {earlier.isPending ? '正在读取…' : `加载更早的 ${Math.min(page.earlier, page.pageSize)} 条`}
          </button>
          {page.earlier > page.pageSize && (
            <button disabled={earlier.isPending} onClick={event => earlier.mutate({ button: event.currentTarget, all: true })}>
              显示全部 {item.messageCount} 条
            </button>
          )}
          {earlier.error && <span role="alert">{earlier.error.message}</span>}
        </div>
      )}
      {page.messages.map(message => <ProjectMessage key={message.id} message={message} />)}
    </>
  );
});

const ProjectMessage = memo(function ProjectMessage({ message }: { message: ChatMessage }) {
  const [fileError, setFileError] = useState('');
  const openFile = async (path: string) => {
    setFileError('');
    try {
      const result = await getIpc().attachments.open(path);
      if (!result.ok) setFileError(result.error || '附件无法打开，请检查文件是否存在。');
    } catch (cause) {
      setFileError(cause instanceof Error ? cause.message : '打开附件失败');
    }
  };
  return (
    <article data-message-id={message.id}
      className={`message ${message.role} ${message.error ? 'error' : ''} ${message.canceled ? 'canceled' : ''}`}
    >
      <div className="message-avatar">{message.role === 'user' ? <Icon name="person" /> : <MiracleMark size={24} />}</div>
      <div className="message-body">
        <div className="message-meta">
          <b>{message.role === 'user' ? '你' : 'MiracleAgents'}</b>
          {message.role === 'user' && message.mode && (
            <span className="message-mode">{MODE_LABEL[message.mode]}</span>
          )}
          {message.role === 'assistant' && message.model && (
            <span className="message-model">{message.model}</span>
          )}
          <time>{formatTime(message.createdAt)}</time>
          {message.unsent && <span className="message-tag">未发送</span>}
          {message.canceled && <span className="message-tag">已停止</span>}
        </div>
        {message.role === 'assistant' && message.run && (
          <ProjectRunTrace run={message.run} compact />
        )}
        {(message.attachments?.length ?? 0) > 0 && (
          <div className="message-attachments">
            {message.attachments?.map(item => (
              <button
                type="button"
                key={item.id}
                className={`attachment-card ${item.kind === 'image' ? 'image' : ''} ${item.kind === 'error' ? 'error' : ''}`}
                title={item.relativePath ? '点击打开原文件' : item.error}
                disabled={!item.relativePath}
                onClick={() => item.relativePath && void openFile(item.relativePath)}
              >
                {item.kind === 'image' && item.thumbnailDataUrl ? (
                  <img src={item.thumbnailDataUrl} alt={item.name} />
                ) : (
                  <span className="attachment-icon">{item.kind === 'image' ? '图' : item.kind === 'text' ? '文' : item.kind === 'error' ? '!' : '件'}</span>
                )}
                <span className="attachment-meta">
                  <b>{item.name}</b>
                  <small>{attachmentSummary(item)}</small>
                </span>
              </button>
            ))}
          </div>
        )}
        {fileError && <p role="alert" className="project-run-error">{fileError}</p>}
        {message.content && (
          <div className="message-content">
            <MarkdownText content={message.content} />
          </div>
        )}
      </div>
    </article>
  );
});

export function ProjectsPage() {
  const ipc = getIpc();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { drafts, setDraft, clearDraft } = useDraftStore();

  const [scope, setScope] = useState(() => readPreference(PROJECT_SCOPE_KEY) ?? '');
  const [selectedId, setSelectedId] = useState(() => readPreference(selectionKey(scope)));
  const [search, setSearch] = useState('');
  const [view, setView] = useState<SidebarView>('tasks');
  const [artifact, setArtifact] = useState<ProjectArtifactHit | null>(null);
  const [checkpointTarget, setCheckpointTarget] = useState<string | null>(null);
  const [pendingMode, setPendingMode] = useState<ProjectMode>('ask');
  const [choosingProject, setChoosingProject] = useState(false);
  const projects = useWorkspaces();
  const projectById = useMemo(() => new Map(projects.data?.map(item => [item.id, item])), [projects.data]);
  const [pendingSelection, setPendingSelection] = useState<Partial<ModelSelection>>({});
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>('run');
  const { historyHost, createHost, panels } = useOutletContext<ProjectLayout>();
  const location = useLocation();
  const lastEntry = useRef<string>();
  const [showInspector, setShowInspector] = useState<boolean | null>(() => window.innerWidth > 1280 ? null : false);
  const [actionsId, setActionsId] = useState<string | null>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const [error, setError] = useState('');
  const { streaming, begin, finish } = useProjectStream();
  const [renameTarget, setRenameTarget] = useState<ProjectConversation | null>(null);

  const conversationsQuery = useQuery({
    queryKey: listKey(scope),
    queryFn: () => ipc.projectChat.list(scope || undefined),
    gcTime: 0
  });

  const settingsQuery = useQuery({
    queryKey: ['settings'],
    queryFn: () => ipc.settings.get()
  });

  const conversations = conversationsQuery.data ?? [];
  const active = useMemo<ProjectConversation | null>(() => {
    return conversations.find(item => item.id === selectedId) ?? conversations[0] ?? null;
  }, [conversations, selectedId]);

  const history = useQuery({
    queryKey: active ? historyKey(active) : ['project-messages'],
    queryFn: active?.messageCount
      ? () => ipc.projectChat.messages(active.id, { firstId: readHistoryStart(`project-messages:${active.id}`) })
      : skipToken,
    placeholderData: (previous, query) => query?.queryKey[1] === active?.id ? previous : undefined,
    gcTime: 0,
    staleTime: Infinity,
    retry: false
  });

  const messageScroll = useStickToBottom<HTMLDivElement>(
    [history.data?.messages.at(-1)?.id, active?.id === streaming?.conversationId ? streaming?.content : null, active?.id],
    active?.id,
    96,
    { storageKey: active && history.data ? `project-messages:${active.id}` : null }
  );

  const { scrollToBottom } = messageScroll;
  useEffect(() => {
    if (!checkpointTarget || history.isLoading) return;
    if (active?.id === checkpointTarget && active.checkpoint) scrollToBottom();
    setCheckpointTarget(null);
  }, [checkpointTarget, active, history.isLoading, scrollToBottom]);

  const browsingFiles = view === 'artifacts';
  const searchLabel = browsingFiles ? '搜索名称或路径' : '搜索任务或消息';
  const keyword = search.trim();
  const [searchTerm, setSearchTerm] = useState('');
  useEffect(() => {
    if (!keyword) return setSearchTerm('');
    const timer = window.setTimeout(() => setSearchTerm(keyword), 140);
    return () => window.clearTimeout(timer);
  }, [keyword]);
  const matches = useQuery({
    queryKey: [...CONVERSATIONS_KEY, 'search', scope, searchTerm],
    enabled: !browsingFiles && Boolean(searchTerm) && keyword === searchTerm,
    queryFn: () => ipc.projectChat.search(searchTerm, scope || undefined),
    select: matchingIds,
    gcTime: 0
  });
  const searching = keyword !== searchTerm || (!browsingFiles && matches.isLoading);
  const visibleConversations = conversations.filter(item =>
    (view !== 'pending' || (item.checkpoint && item.id !== streaming?.conversationId)) &&
    (!keyword || matches.data?.has(item.id)));

  const pinnedConversations = visibleConversations.filter(item => item.pinned);
  const recentConversations = visibleConversations.filter(item => !item.pinned);
  const mode: ProjectMode = active?.mode ?? pendingMode;
  const projectId = active?.projectId || scope || 'default';
  const workspace = projectById.get(projectId);
  const scopeName = !scope ? '全部任务' : scope === 'default' ? '未绑定' : projectById.get(scope)?.name ?? '目录不可用';
  const draftKey = active?.id ? draftKeys.project(active.id) : draftKeys.projectNew(projectId);
  const draft = drafts[draftKey] ?? '';
  const { attachments, getAttachmentDraft, setAttachments, forgetAttachments, picking, progress, canceling, cancelFailed, pick, cancel } =
    useAttachmentDraft(draftKey, active?.id);
  const keepHistory = Boolean(active && (active.messageCount || active.checkpoint || draft || attachments.length));
  const missingPart = attachments.some(item => item.part == null ? item.requiresPart
    : !Number.isInteger(item.part) || item.part < 1 || item.part > (item.partCount ?? 0));
  const isStreamingActive = Boolean(streaming && active?.id === streaming.conversationId);
  const lastMessage = history.data?.messages.at(-1) ?? null;
  const providers = settingsQuery.data?.providers ?? [];
  const defaultProvider = providers.find(item => item.id === settingsQuery.data?.activeProviderId)
    ?? providers.find(item => item.enabled)
    ?? null;
  const providerId = active?.providerId || pendingSelection.providerId || defaultProvider?.id || '';
  const native = providerId === CODEX;
  const { catalog, models: nativeModels, preferences } = useCodexModels(native && location.pathname === '/projects');
  const nativeModel = (active ? active.model : pendingSelection.model)
    || nativeModels?.find(item => item.isDefault)?.id || (nativeModels?.length === 1 ? nativeModels[0].id : '');
  const selectedNative = nativeModels?.find(item => item.id === nativeModel);
  const nativeReady = catalog.isSuccess && !!selectedNative;
  const savedEffort = active ? active.codexEffort : pendingSelection.codexEffort;
  const { options: nativeEfforts, defaultEffort, invalid } = codexEfforts(selectedNative, savedEffort);
  const invalidEffort = native && nativeReady && invalid;
  const selection: ModelSelection = native ? {
    providerId, model: nativeModel, codexEffort: savedEffort ?? defaultEffort
  } : {
    providerId,
    model: active?.model || pendingSelection.model || defaultProvider?.selectedModel || '',
    reasoningEffort: active?.reasoningEffort || pendingSelection.reasoningEffort || defaultProvider?.reasoningEffort || 'medium'
  };
  const selectedProvider: ProviderConfig | null = native ? null : providers.find(item => item.id === selection.providerId) ?? defaultProvider;
  const effortOptions = native ? nativeEfforts : selectedProvider?.reasoningSupported ? API_EFFORTS : [];
  const effort = native ? selection.codexEffort : selection.reasoningEffort;
  const openProvider = () => navigate('/models', { state: { from: '/projects', section: 'providers', providerId: native ? CODEX : selectedProvider?.id } });
  const modelOptions = useMemo(() => {
    if (native) return nativeModels ?? [];
    const ids = new Set<string>();
    const list: Array<{ id: string; name?: string }> = [];
    for (const item of selectedProvider?.models ?? []) {
      if (!ids.has(item.id)) {
        ids.add(item.id);
        list.push(item);
      }
    }
    if (selection.model && !ids.has(selection.model)) list.unshift({ id: selection.model });
    return list;
  }, [native, nativeModels, selectedProvider, selection.model]);

  function changeView(next: SidebarView) {
    setView(next);
    setActionsId(null);
    setSearch('');
    setArtifact(null);
    setCheckpointTarget(null);
  }

  useLayoutEffect(() => {
    if (location.pathname !== '/projects' || !historyHost || lastEntry.current === location.key) return;
    lastEntry.current = location.key;
    const next = sidebarViews.find(([id]) => id === location.state?.section);
    if (!next) return;
    changeView(next[0]);
    setSearch(location.state.query || '');
    searchRef.current?.focus();
  }, [location.key, historyHost]);

  function openScope(next: string, id?: string) {
    changeView(id ? 'tasks' : view);
    setScope(next);
    setSelectedId(id ?? readPreference(selectionKey(next)));
    setPendingMode('ask');
  }

  function showSaved(saved: ProjectConversation, sending = false) {
    if (!sending) {
      const source = draftKeys.projectNew(saved.projectId);
      const target = draftKeys.project(saved.id);
      const items = getAttachmentDraft(source).items;
      if (drafts[source]) {
        setDraft(target, drafts[source]);
        clearDraft(source);
      }
      if (items.length) {
        setAttachments(items, target);
        forgetAttachments(source);
      }
    }
    const next = scope ? saved.projectId : '';
    if (next === scope) {
      queryClient.setQueryData<ProjectConversation[]>(listKey(scope), (items = []) =>
        [saved, ...items.filter(item => item.id !== saved.id)]);
    }
    openScope(next, saved.id);
    void queryClient.invalidateQueries({ queryKey: CONVERSATIONS_KEY });
  }

  useEffect(() => {
    if (active?.id) setSelectedId(active.id);
    try {
      window.localStorage.setItem(PROJECT_SCOPE_KEY, scope);
      if (active?.id) window.localStorage.setItem(selectionKey(scope), active.id);
    } catch {
      // 存储受限时仍可在当前页面切换项目。
    }
  }, [scope, active?.id]);

  useEffect(() => {
    setPendingSelection({});
    setError('');
  }, [active?.id, draftKey]);

  const createMutation = useMutation({
    mutationFn: (nextMode?: ProjectMode) => ipc.projectChat.create({
      projectId,
      mode: nextMode ?? pendingMode,
      ...selection
    }),
    onError: cause => setError(cause.message || '无法创建任务'),
    onSuccess: (conversation, nextMode) => {
      showSaved(conversation, nextMode !== undefined);
      inputRef.current?.focus();
      setPendingMode(conversation.mode);
    }
  });

  const renameMutation = useMutation({
    mutationFn: ({ id, title }: { id: string; title: string }) => ipc.projectChat.rename(id, title),
    onSuccess: () => {
      setRenameTarget(null);
      queryClient.invalidateQueries({ queryKey: CONVERSATIONS_KEY });
    },
    onError: cause => {
      setError(cause instanceof Error ? cause.message : '重命名失败');
    }
  });

  const openRenameDialog = (conversation: ProjectConversation) => {
    renameMutation.reset();
    setError('');
    setRenameTarget(conversation);
  };

  const updateMutation = useMutation({
    mutationFn: ({ id, patch }: { id: string; patch: Parameters<typeof ipc.projectChat.update>[1] }) =>
      ipc.projectChat.update(id, patch),
    onError: cause => setError(cause.message || '保存任务设置失败'),
    onSuccess: () => {
      setError('');
      return queryClient.invalidateQueries({ queryKey: CONVERSATIONS_KEY });
    }
  });

  const deleteMutation = useMutation({
    mutationFn: (id: string) => ipc.projectChat.remove(id),
    onError: cause => setError(cause.message || '删除任务失败'),
    onSuccess: (_data, id) => {
      const key = draftKeys.project(id);
      clearDraft(key);
      forgetAttachments(key);
      if (selectedId === id) setSelectedId(null);
      queryClient.invalidateQueries({ queryKey: CONVERSATIONS_KEY });
    }
  });

  const sendMutation = useMutation({
    mutationFn: async ({ conversationId, text, sendMode, modelSelection, messageAttachments, resumeId }: {
      conversationId: string; text: string; sendMode: ProjectMode; modelSelection: ModelSelection;
      messageAttachments: AttachmentDraft[]; resumeId?: string
    }) => {
      const requestId = `run-${crypto.randomUUID()}`;
      begin(requestId, conversationId, projectId, Boolean(resumeId));
      return ipc.projectChat.send({
        conversationId,
        text,
        requestId,
        resumeId,
        mode: sendMode,
        ...(modelSelection.providerId === CODEX && sendMode !== 'craft' && preferences.resume && { codexResume: true }),
        ...(modelSelection.providerId === CODEX && sendMode === 'craft' && preferences.previewWrites && { previewWrites: true }),
        attachments: messageAttachments,
        ...modelSelection
      });
    },
    onError: (cause, { conversationId }) => {
      if (active?.id === conversationId) setError(cause instanceof Error ? cause.message : '模型请求失败');
    },
    onSettled: async () => {
      finish();
      await queryClient.invalidateQueries({ queryKey: CONVERSATIONS_KEY });
    }
  });

  const handleModeChange = (nextMode: ProjectMode) => {
    if (!active) {
      setPendingMode(nextMode);
      return;
    }
    if (active.mode === nextMode) return;
    updateMutation.mutate({ id: active.id, patch: { mode: nextMode } });
  };

  const handleSelectionChange = (patch: Partial<ModelSelection>) => {
    const providerId = patch.providerId ?? selection.providerId;
    const provider = providers.find(item => item.id === providerId);
    const model = patch.model
      ?? (patch.providerId ? provider?.selectedModel : selection.model)
      ?? '';
    if (!providerId || (!model && providerId !== CODEX)) return;
    const next: ModelSelection = providerId === CODEX ? {
      providerId, model, codexEffort: patch.codexEffort ?? null
    } : {
      providerId, model,
      reasoningEffort: patch.reasoningEffort ?? (patch.providerId ? provider?.reasoningEffort : selection.reasoningEffort) ?? 'medium'
    };
    if (active) updateMutation.mutate({ id: active.id, patch: next });
    else setPendingSelection(next);
  };

  const handleSend = async () => {
    const text = draft.trim();
    const readyAttachments = attachments.filter(item => item.relativePath);
    if (!canSend) return;
    if (!native && (!selectedProvider?.apiKeyConfigured || !selection.model)) {
      setError(selectedProvider?.apiKeyUnavailable ? '无法读取已保存的密钥，请检查模型连接。' : '请先在设置的“模型连接”中选择模型并配置密钥。');
      return;
    }
    if (active?.checkpoint && !await confirmAction({
      title: '替换当前检查点？', action: '替换并发送', kind: 'replace',
      detail: '发送后将无法从此进度恢复。要继续原任务，请取消并选择“从检查点继续”。'
    })) return;

    setError('');
    messageScroll.scrollToBottom('smooth');
    let conversationId = active?.id;
    if (!conversationId) {
      try {
        conversationId = (await createMutation.mutateAsync(mode)).id;
      } catch {
        return;
      }
    }

    const messageAttachments = readyAttachments;
    const previousAttachments = attachments;
    clearDraft(draftKey);
    setAttachments([]);
    const restoreDraft = () => {
      const key = draftKeys.project(conversationId);
      const unsent = useDraftStore.getState().drafts[key];
      setDraft(key, unsent ? text + '\n' + unsent : text);
      setAttachments(previousAttachments, key);
    };
    try {
      const response = await sendMutation.mutateAsync({
        conversationId,
        text,
        sendMode: mode,
        modelSelection: selection,
        messageAttachments
      });
      if (response.unsent) restoreDraft();
    } catch {
      restoreDraft();
    }
  };

  const checkpoint = active?.checkpoint;
  const resumeDisabled = sendMutation.isPending || updateMutation.isPending || invalidEffort || mode !== 'craft';
  const handleResume = () => {
    if (!active || !checkpoint?.id || resumeDisabled) return;
    setError('');
    messageScroll.scrollToBottom('smooth');
    sendMutation.mutate({
      conversationId: active.id, resumeId: checkpoint.id, text: '', sendMode: mode,
      modelSelection: selection, messageAttachments: []
    });
  };

  const handleCancel = async () => {
    if (!streaming) return;
    try {
      const result = await ipc.projectChat.cancel(streaming.requestId);
      if (!result.ok) setError(result.error || '停止任务失败');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '停止任务失败');
    }
  };

  const runningLabel = liveStatus(streaming);
  const renderConversation = (item: ProjectConversation) => {
    const expanded = actionsId === item.id;
    const selected = active?.id === item.id;
    const running = streaming?.conversationId === item.id;
    const resumeLabel = item.checkpoint?.recovery === 'blocked' ? '已阻止'
      : item.checkpoint?.recovery === 'verify' ? '需核对' : '可恢复';
    return (
      <div key={item.id} className={selected ? 'task-row selected' : 'task-row'}
        onBlur={event => {
          if (expanded && !event.currentTarget.contains(event.relatedTarget)) setActionsId(null);
        }}
        onKeyDown={event => {
          if (event.key === 'Escape' && expanded) {
            setActionsId(null);
            event.currentTarget.querySelector<HTMLButtonElement>('.task-more')?.focus();
          }
        }}>
        <button className="task-link" aria-current={selected ? 'true' : undefined}
          onClick={() => {
            setActionsId(null);
            setSelectedId(item.id);
            if (view === 'pending') {
              setInspectorTab('run');
              setCheckpointTarget(item.id);
            }
          }} onDoubleClick={() => openRenameDialog(item)} title={item.title}>
          <Icon name={running ? 'activity' : modeIcon[item.mode]} size={17} />
          <span><b>{item.title}</b>
            <small title={projectById.get(item.projectId)?.path}>
              {running ? runningLabel : item.checkpoint ? resumeLabel : formatTime(item.updatedAt)}
              {view === 'pending' && item.checkpoint?.id && ` · ${item.checkpoint.completedRounds}/${item.checkpoint.maxToolRounds} 轮`}
              {!scope && projectById.has(item.projectId) && ` · ${projectById.get(item.projectId)?.name}`}
            </small>
          </span>
        </button>
        <button className="task-more" aria-label={`更多操作，${item.title}`} title="更多操作"
          aria-expanded={expanded} onClick={() => setActionsId(expanded ? null : item.id)}>
          <Icon name="more" size={16} />
        </button>
        {expanded && <div className="task-actions" role="group" aria-label="任务操作"
          onClick={event => {
            event.currentTarget.parentElement?.querySelector<HTMLButtonElement>('.task-more')?.focus();
            setActionsId(null);
          }}>
          <button title={item.pinned ? '取消置顶' : '置顶任务'} aria-pressed={item.pinned}
            onClick={() => updateMutation.mutate({ id: item.id, patch: { pinned: !item.pinned } })}>
            <Icon name="pin" size={14} />{item.pinned ? '取消置顶' : '置顶'}
          </button>
          <button title="重命名" aria-label={`重命名 ${item.title}`} onClick={() => openRenameDialog(item)}>
            <Icon name="edit" size={14} />改名
          </button>
          <button title={running ? '请先停止任务' : '删除任务'} aria-label={`删除 ${item.title}`} disabled={running}
            onClick={async () => {
              if (await confirmAction({ title: `删除「${item.title}」？`, detail: '此操作不可撤销。' })) deleteMutation.mutate(item.id);
            }}>
            <Icon name="trash" size={14} />删除
          </button>
        </div>}
      </div>
    );
  };

  function renderResults() {
    if (conversationsQuery.isLoading) return <div className="empty-mini">正在读取任务…</div>;
    if (conversationsQuery.isError) {
      return (
        <div className="empty-mini" role="alert">
          <span>读取任务失败</span>
          <button onClick={() => void conversationsQuery.refetch()}>重新加载</button>
        </div>
      );
    }
    if (searching) return <div className="empty-mini" role="status">正在搜索…</div>;
    if (browsingFiles) {
      return (
        <ArtifactResults scope={scope} keyword={keyword} conversations={conversations} selected={artifact}
          onSelect={item => {
            setSelectedId(item.conversationId);
            setArtifact({ ...item });
            setInspectorTab('artifacts');
            setShowInspector(true);
          }} />
      );
    }
    if (matches.isError) return <button onClick={() => void matches.refetch()}>搜索失败，点击重试</button>;
    if (!visibleConversations.length) {
      const emptyLabel = view === 'pending' ? '暂无待处理任务' : '还没有任务';
      return <div className="empty-mini"><b>{keyword ? '没有匹配任务' : emptyLabel}</b></div>;
    }
    return (
      <>
        {pinnedConversations.length > 0 && <div className="group-label">置顶</div>}
        {pinnedConversations.map(renderConversation)}
        {recentConversations.length > 0 && <div className="group-label">最近</div>}
        {recentConversations.map(renderConversation)}
      </>
    );
  }

  const draftLocked = !active && (!conversationsQuery.isSuccess || createMutation.isPending);
  const needsDirectory = native && mode === 'craft' && !workspace;
  const canSend = Boolean(!draftLocked && !missingPart && (!native || (nativeReady && !invalidEffort && !attachments.length && !needsDirectory))
    && (draft.trim() || attachments.some(item => item.relativePath))
    && !picking && !createMutation.isPending && !updateMutation.isPending && !sendMutation.isPending);

  const lastAssistant = lastMessage?.role === 'assistant' ? lastMessage : null;
  const liveRun = isStreamingActive ? (streaming?.run ?? null) : null;
  const latestRun = isStreamingActive ? liveRun : lastMessage?.role === 'assistant' ? lastMessage.run : null;
  const runArtifacts = useMemo<ProjectArtifact[]>(() => {
    const byPath = new Map<string, ProjectArtifact>();
    for (const artifact of history.data?.artifacts ?? []) {
      byPath.set(`${artifact.type}:${artifact.path}`, artifact);
    }
    for (const artifact of liveRun?.artifacts ?? []) {
      byPath.set(`${artifact.type}:${artifact.path}`, artifact);
    }
    return [...byPath.values()].sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
  }, [history.data?.artifacts, liveRun?.artifacts]);

  const inspectorRun = latestRun;
  const taskUsage = inspectorRun?.taskUsage;
  const usage = formatUsageTokens(inspectorRun?.lastUsage === undefined ? inspectorRun?.usage : inspectorRun.lastUsage);
  const runState = (() => {
    if (isStreamingActive) return 'running';
    if (checkpoint) return checkpoint.recovery === 'blocked' ? 'blocked' : 'paused';
    if (lastMessage?.role === 'user') return 'interrupted';
    if (lastAssistant?.error) return 'failed';
    if (lastAssistant?.canceled) return 'canceled';
    return lastAssistant ? 'completed' : 'idle';
  })();
  const [runStatusLabel, tone] = ({
    running: [runningLabel, 'active'],
    failed: ['请求失败', 'danger'], canceled: ['已停止', 'warning'],
    interrupted: ['响应中断', 'warning'], paused: [checkpoint?.recovery === 'verify' ? '需核对' : '可恢复', 'warning'], blocked: ['已阻止', 'warning'],
    completed: ['已完成', 'success'], idle: ['待命', 'idle']
  } as const)[runState];
  const isEmpty = !active?.messageCount && !checkpoint && !isStreamingActive;
  const inspectorOpen = showInspector ?? !isEmpty;
  const workspaceButton = (
    <button className="workspace-toggle" title={workspace?.path || '选择项目目录'} aria-haspopup="dialog"
      aria-label={`项目目录，${workspace?.path ?? (projectId === 'default' ? '未绑定' : '不可用')}`}
      disabled={draftLocked || isStreamingActive || picking || createMutation.isPending || sendMutation.isPending}
      onClick={() => setChoosingProject(true)}>
      <Icon name="folder" size={16} />
      <span>{workspace?.name || (projectId === 'default' ? '项目目录' : '目录不可用')}</span>
      {isEmpty && <Icon name="chevron" size={13} />}
    </button>
  );

  return (
    <div className="task-workspace" data-inspector={inspectorOpen}>
      {createHost && createPortal(
        <button className="new-task" onClick={() => createMutation.mutate()} disabled={draftLocked || createMutation.isPending || (!active && picking)}
          title="新建任务" aria-label="新建任务"><Icon name="plus" size={16} /><span className="dock-label">新任务</span></button>, createHost)}
      {historyHost && createPortal(
      <section className="conversation-sidebar" aria-label="任务列表">
        <div className="task-sidebar-head">
          <h2 className="task-scope" title={projectById.get(scope)?.path ?? scopeName}>
            <span>{scopeName}</span>
            <Icon name="chevron" size={13} />
            <select aria-label="筛选项目" value={scope} disabled={createMutation.isPending}
              onChange={event => openScope(event.target.value)}>
              <option value="">全部任务</option>
              <option value="default">未绑定</option>
              {scope && scope !== 'default' && !projectById.has(scope) && <option disabled value={scope}>目录不可用</option>}
              {projects.data?.map(item => <option key={item.id} value={item.id}>{item.path}</option>)}
            </select>
          </h2>
        </div>
        <div className="segments task-views" role="group" aria-label="项目视图" onKeyDown={switchSegment}>
          {sidebarViews.map(([id, label]) => (
            <button key={id} className={view === id ? 'active' : ''} aria-pressed={view === id}
              onClick={() => { if (view !== id) changeView(id); }}>{label}</button>
          ))}
        </div>
        <div className="task-search">
          <Icon name="search" size={16} />
          <input ref={searchRef} value={search} onKeyDown={event => {
            if (event.key === 'Escape' && !event.nativeEvent.isComposing) setSearch('');
          }} onChange={event => setSearch(event.target.value)} placeholder={searchLabel} aria-label={searchLabel} />
          {search && <button onClick={() => { setSearch(''); searchRef.current?.focus(); }} aria-label="清空搜索"><Icon name="close" size={14} /></button>}
        </div>
        <div className="conversation-list" key={scope + ':' + view}>
          {renderResults()}
        </div>
      </section>, historyHost)}

      <section className="chat-column task-column" data-empty={isEmpty}>
        {choosingProject && <WorkspaceDialog key={active?.id} current={projectId} newTask={keepHistory}
          onClose={() => setChoosingProject(false)}
          onSave={async id => {
            if (!active) {
              openScope(id);
              return;
            }
            if (getAttachmentDraft(draftKeys.projectNew(id)).requestId) {
              throw new Error('目标项目正在导入附件，请稍后重试。');
            }
            const saved = keepHistory
              ? await ipc.projectChat.create({ projectId: id, mode, ...selection })
              : await ipc.projectChat.bind(active.id, id);
            showSaved(saved);
          }} />}
        <header className="task-header">
          <h1 title={active?.title}>{active?.title ?? '新任务'}</h1>
          {active && (
            <button className="task-icon" title="重命名任务" aria-label="重命名当前任务" onClick={() => openRenameDialog(active)}>
              <Icon name="edit" size={15} />
            </button>
          )}
          <div className="task-state" role="status">{runState !== 'idle' && <StatusPill tone={tone}>{runStatusLabel}</StatusPill>}</div>
          <div className="task-tools" role="group" aria-label="任务工具">
            {!isEmpty && workspaceButton}
            <button className="inspector-toggle" onClick={() => setShowInspector(!inspectorOpen)} aria-expanded={inspectorOpen}
              aria-controls="task-details" title={inspectorOpen ? '收起详情' : '显示运行、上下文与产物'}>
              <Icon name="panel" size={17} />详情
            </button>
          </div>
        </header>

        <div
          className="message-scroll" hidden={isEmpty} data-position-key={`project-messages:${active?.id}`}
          ref={messageScroll.containerRef}
          onScroll={messageScroll.handleScroll}
        >
          {active && !isEmpty && (
            <div className="message-list">
              {history.isLoading && <div role="status" className="empty-mini">正在读取消息…</div>}
              {history.isError && <div role="alert" className="empty-mini">
                <span>{history.error.message}</span>
                <button onClick={() => void history.refetch()}>重新读取消息</button>
              </div>}
              {history.data && <ProjectHistory key={active.id} item={active} page={history.data} />}
              {checkpoint && !isStreamingActive && (
                <section className="craft-checkpoint" aria-label="任务检查点">
                  <strong>执行检查点{checkpoint.id && ` · 已用 ${checkpoint.completedRounds} / ${checkpoint.maxToolRounds} 轮`}</strong>
                  {checkpoint.recovery === 'blocked' ? (
                    <span>{checkpoint.reason === 'TOOL_ROUND_LIMIT'
                      ? '工具轮数已达上限，请检查交付结果。'
                      : checkpoint.reason === 'invalid_checkpoint'
                        ? '无法读取检查点，请先检查任务记录。'
                        : checkpoint.reason === 'COMMAND_TIMEOUT'
                          ? '命令超时，请核实进程和文件改动。不会自动重试。'
                          : `已停止恢复，请先核实上次${checkpoint.pendingAction || '工具'}操作的结果及授权。`}</span>
                  ) : checkpoint.nativeModel && (!native || !nativeReady || selection.model !== checkpoint.nativeModel) ? (
                    <span>请选择原模型 codex · {checkpoint.nativeModel}</span>
                  ) : !native && selectedProvider?.apiKeyUnavailable ? (
                    <>
                      <span>无法读取已保存的密钥。检查点已保留，恢复连接后可继续。</span>
                      <button onClick={openProvider}>检查模型连接</button>
                    </>
                  ) : (
                    <>
                      {checkpoint.nextAction === 'final_answer' && <span>工具轮数已用完，继续后仅请求最终答复。</span>}
                      {checkpoint.nextAction === 'check_budget' && <span>已触及费用上限，请核实用量预算后再继续。</span>}
                      {checkpoint.nextAction === 'check_context' && <span>上下文空间不足，可在原供应商中选择窗口更大的模型。</span>}
                      <span>{checkpoint.nextAction === 'request_again' ? '上次确认已失效，操作未执行。继续后按需重新询问。'
                        : checkpoint.nativeModel ? '核对账号、项目和已写入文件后继续。已完成的命令不会自动重放。'
                        : checkpoint.recovery === 'verify'
                        ? `上次写入结果未知，将先只读核对 ${checkpoint.path}，内容一致后继续。`
                        : '继续原任务会保留已用轮数，并重新检查权限。发送新消息会替换此检查点。'}</span>
                      <button onClick={handleResume} disabled={resumeDisabled}>
                        {mode !== 'craft' ? '请切换至执行模式' : checkpoint.recovery === 'verify' ? '核对文件并继续' : '从检查点继续'}
                      </button>
                    </>
                  )}
                </section>
              )}
              {isStreamingActive && (streaming?.content || streaming?.run) && (
                <article className="message assistant streaming">
                  <div className="message-avatar"><MiracleMark size={24} /></div>
                  <div className="message-body">
                    <div className="message-meta">
                      <b>MiracleAgents</b>
                    </div>
                    {streaming.run && <ProjectRunTrace run={streaming.run} live compact />}
                    {streaming.content && (
                      <div className="message-content">
                        <MarkdownText content={streaming.content} />
                      </div>
                    )}
                  </div>
                </article>
              )}
            </div>
          )}
        </div>

        {error && <div className="inline-error" role="alert">{error}</div>}

        <footer className="composer-shell">
          {isEmpty && (
            <div className="task-welcome">
              <h2>今天想完成什么？</h2>
              {workspaceButton}
            </div>
          )}
          <div className="composer task-composer">
            <div className="composer-mode-row">
              <label className="task-mode" data-mode={mode}>
                <Icon name={modeIcon[mode]} size={16} />{MODE_LABEL[mode]}<Icon name="chevron" size={13} />
                <select aria-label="任务模式" value={mode} disabled={isStreamingActive || updateMutation.isPending}
                  onChange={event => handleModeChange(event.target.value as ProjectMode)}>
                  {MODES.map(item => <option key={item.id} value={item.id} data-hint={item.hint}
                    aria-label={`${MODE_LABEL[item.id]}，${item.hint}`}>{MODE_LABEL[item.id]}</option>)}
                </select>
              </label>
              {mode === 'craft' && <span>{needsDirectory
                ? active?.messageCount ? '请新建任务并绑定项目目录' : '请先选择项目目录'
                : native ? '仅本次执行 · 高危操作需确认' : '按授权修改文件、执行命令'}</span>}
              {native && !catalog.isFetching && !nativeReady && (
                <button type="button" className="link-button" onClick={openProvider}>
                  {catalog.isError ? '检查登录' : '管理模型'}
                </button>
              )}
              {native && attachments.length > 0 && <span role="alert">codex 暂不支持附件，请先移除</span>}
              {invalidEffort && <span role="alert">原推理强度不可用，请重新选择</span>}
            </div>
            {progress && <ImportProgress source={progress} canceling={canceling} cancelFailed={cancelFailed} cancel={cancel} />}
            {attachments.length > 0 && (
              <div className="composer-attachments">
                {attachments.map(item => (
                  <div key={item.id} className={`attachment-chip ${item.kind === 'error' ? 'error' : ''}`}>
                    {item.kind === 'image' && item.thumbnailDataUrl ? (
                      <img src={item.thumbnailDataUrl} alt={item.name} />
                    ) : (
                      <span className="attachment-chip-icon">{item.kind === 'image' ? '图' : item.kind === 'text' ? '文' : item.kind === 'error' ? '!' : '件'}</span>
                    )}
                    <span className="attachment-chip-text">
                      <b title={item.name}>{item.name}</b>
                      {item.partCount ? (
                        <label className="attachment-part">
                          <span>{item.requiresPart ? '必选' : '选段'}</span>
                          <input type="number" min={1} max={item.partCount} value={item.part ?? ''}
                            placeholder={item.requiresPart ? '段号' : '全文'} required={item.requiresPart}
                            aria-label={`${item.name} 发送段号，共 ${item.partCount} 段`}
                            onChange={event => {
                              const value = event.target.valueAsNumber;
                              const part = Number.isNaN(value) ? undefined : value;
                              setAttachments(attachments.map(file => file.id === item.id ? { ...file, part } : file));
                            }} />
                          <span>/ {item.partCount}</span>
                        </label>
                      ) : <small title={attachmentSummary(item)}>{attachmentSummary(item)}</small>}
                    </span>
                    <button
                      type="button"
                      aria-label={`移除 ${item.name}`}
                      onClick={() => setAttachments(attachments.filter(candidate => candidate.id !== item.id))}
                    >
                      ×
                    </button>
                  </div>
                ))}
              </div>
            )}
            {attachments.some(item => item.partCount) && (
              <p className="attachment-hint" role="status">
                {missingPart ? '请填写有效段号' : '可按段发送'} · 每段约 32 KiB，超过 12 MiB 须选段
              </p>
            )}
            <AutoTextarea ref={inputRef} aria-label="任务内容"
              readOnly={draftLocked}
              value={draft}
              placeholder={mode === 'plan' ? '描述目标与约束' : mode === 'craft' ? '描述要完成的任务' : '输入问题'}
              aria-description="Enter 发送，Shift + Enter 换行"
              onChange={event => setDraft(draftKey, event.target.value)}
              onKeyDown={event => {
                if (isSubmitKey(event)) {
                  event.preventDefault();
                  void handleSend();
                }
              }}
            />
            <div className="composer-bar">
              <div className="composer-model-controls">
                <ComposerAddMenu
                  disabled={native || draftLocked || picking || isStreamingActive || attachments.filter(item => item.relativePath).length >= 12}
                  picking={picking}
                  onPick={kind => void pick(kind)}
                />
                <select
                  disabled={isStreamingActive || updateMutation.isPending} aria-label="选择模型供应商"
                  value={selection.providerId}
                  onChange={event => handleSelectionChange({ providerId: event.target.value })}
                >
                  {providers.length === 0 && <option value="">未配置供应商</option>}
                  <option value={CODEX}>codex</option>
                  {providers.map(item => (
                    <option key={item.id} value={item.id}>
                      {item.label}{item.apiKeyUnavailable ? '（不可读）' : item.apiKeyConfigured ? '' : '（缺 Key）'}
                    </option>
                  ))}
                </select>
                <select
                  disabled={isStreamingActive || updateMutation.isPending || (native && !nativeModels?.length)} aria-label="选择模型"
                  value={native && !selectedNative ? '' : selection.model}
                  onChange={event => handleSelectionChange({ model: event.target.value })}
                >
                  {(!selection.model || (native && !selectedNative)) && <option value="" disabled>
                    {native && catalog.isFetching ? '连接中…' : native && nativeModel ? '请重新选择模型' : '选择模型'}
                  </option>}
                  {modelOptions.map(item => {
                    const availability = selectedProvider?.availableModelIds ?? [];
                    const unlisted = availability.length > 0 && !availability.includes(item.id);
                    return (
                      <option key={item.id} value={item.id}>
                        {native ? item.name || item.id : item.id}{unlisted ? '（网关未列出）' : ''}
                      </option>
                    );
                  })}
                </select>
                {native && !nativeReady ? (
                  <span className="composer-auto-effort" role="status" title={catalog.error?.message || (mode === 'craft' ? 'codex · 受控项目工具' : 'codex · 文字对话')}>
                    {catalog.isFetching ? '连接中' : catalog.isError ? '未连接' : '已登录'}
                  </span>
                ) : effortOptions.length || invalidEffort ? (
                  <select
                    disabled={isStreamingActive || updateMutation.isPending} aria-label="推理强度"
                    value={effort ?? ''}
                    aria-invalid={invalidEffort}
                    onChange={event => handleSelectionChange(native
                      ? { codexEffort: event.target.value || null }
                      : { reasoningEffort: event.target.value as ReasoningEffort })}
                    title={effort ? `推理强度 · ${effort}` : '由模型自动选择推理强度'}
                  >
                    {invalidEffort && <option value={effort ?? ''} disabled>重选强度</option>}
                    {native && !defaultEffort && <option value="">推理自动</option>}
                    {effortOptions.map(item => (
                      <option key={item} value={item}>推理：{effortLabel(item)}</option>
                    ))}
                  </select>
                ) : (
                  <span className="composer-auto-effort" title="该模型由服务端自动控制思考过程">推理自适应</span>
                )}
              </div>
              {streaming && !isStreamingActive ? (
                <button disabled={createMutation.isPending}
                  onClick={() => openScope(scope ? streaming.projectId : '', streaming.conversationId)}>返回执行中的任务</button>
              ) : isStreamingActive ? (
                <button className="stop-button" aria-label="停止当前任务" onClick={handleCancel}>停止</button>
              ) : (
                <button
                  className="send-button"
                  disabled={!canSend}
                  onClick={handleSend}
                >
                  <Icon name="up" size={16} />{sendMutation.isPending ? '发送中…' : '发送'}
                </button>
              )}
            </div>
          </div>
          {isEmpty && (
            <div className="task-examples">
              <div className="task-starters">
                {SUGGESTIONS[mode].map(([label, text]) => (
                  <button key={label} title={text} disabled={draftLocked} onClick={() => {
                    setDraft(draftKey, draft ? draft + '\n' + text : text);
                    inputRef.current?.focus();
                  }}>
                    {label}
                  </button>
                ))}
              </div>
              {!!selectedProvider && !selectedProvider.apiKeyConfigured && (
                <button className="connect-provider" onClick={openProvider}>{selectedProvider.apiKeyUnavailable ? '检查模型连接' : '配置模型连接'} <Icon name="next" size={14} /></button>
              )}
            </div>
          )}
        </footer>
      </section>

      <aside id="task-details" aria-label="任务详情" className="task-inspector" hidden={!inspectorOpen}>
        <div className="inspector-tabs segments" role="group" aria-label="详情视图" onKeyDown={switchSegment}>
          {([
            ['run', '运行'],
            ['context', '上下文'],
            ['artifacts', '产物']
          ] as Array<[InspectorTab, string]>).map(([id, label]) => (
            <button key={id} aria-pressed={inspectorTab === id} className={inspectorTab === id ? 'active' : ''} onClick={() => setInspectorTab(id)}>
              {label}
            </button>
          ))}
        </div>

        {inspectorOpen && inspectorTab === 'run' && (
          <div className="inspector-panel">
            <div className="project-run-summary">
              <h3>执行轨迹</h3>
              {inspectorRun && <span>{formatTime(inspectorRun.startedAt)}</span>}
            </div>
            {inspectorRun ? (
              <>
                <dl className="kv compact-kv">
                  <div><dt>耗时</dt><dd>{formatRunDuration(inspectorRun.durationMs) || (runState === 'running' ? '进行中' : '—')}</dd></div>
                  <div><dt>模型</dt><dd>{inspectorRun.model || selection.model || '—'}</dd></div>
                  <div><dt>轮次</dt><dd>模型 {inspectorRun.modelRounds ?? 0} 轮 · 工具 {inspectorRun.toolRounds ?? 0} 次</dd></div>
                  {taskUsage && (
                    <>
                      <div><dt>任务累计</dt><dd>{taskUsage.totalTokens.toLocaleString()} Tokens · {taskUsage.calls} 次记录</dd></div>
                      <div><dt>估算费用</dt><dd>{formatUsageCost(taskUsage)}</dd></div>
                      <div><dt>缓存命中率</dt><dd>{formatHitRatio(taskUsage)} · {taskUsage.cacheReportedCalls} 次上报</dd></div>
                      {taskUsage.cacheReportedCalls > 0 && <div><dt>缓存读取</dt><dd>{taskUsage.cacheReadTokens.toLocaleString()} / {taskUsage.cacheInputTokens.toLocaleString()} Tokens</dd></div>}
                      {taskUsage.unknownCalls > 0 && <div><dt>用量缺失</dt><dd>{taskUsage.unknownCalls} 次未计入总量</dd></div>}
                    </>
                  )}
                  {usage && (
                    <div>
                      <dt>末次用量</dt>
                      <dd>
                        入 {usage.input ?? '—'} · 出 {usage.output ?? '—'}
                        {usage.total ? ` · 总 ${usage.total}` : ''}
                      </dd>
                    </div>
                  )}
                </dl>
                {inspectorRun.error && <p className="project-run-error">{inspectorRun.error}</p>}
                <ProjectRunTrace key={inspectorRun.id} run={inspectorRun} />
              </>
            ) : (
              <div className="run-placeholder">
                <Icon name="activity" size={26} />
                <b>{checkpoint || isStreamingActive ? runStatusLabel : runState === 'idle' ? '等待任务开始' : '没有本轮记录'}</b>
                {checkpoint && <span>请查看对话中的检查点</span>}
              </div>
            )}
          </div>
        )}

        {inspectorOpen && inspectorTab === 'context' && (
          <div className="inspector-panel">
            <h3>任务上下文</h3>
            <dl className="kv compact-kv">
              <div><dt>模式</dt><dd>{MODE_LABEL[mode]}</dd></div>
              <div><dt>供应商</dt><dd>{native ? 'codex' : selectedProvider?.label || '未选择'}</dd></div>
              <div><dt>模型</dt><dd>{native ? selectedNative?.name || '未选择' : selection.model || '未配置'}</dd></div>
              <div><dt>推理强度</dt><dd>{native && !nativeReady ? '—' : invalidEffort ? '请重新选择'
                : effort && effortOptions.length ? effortLabel(effort) : '服务端自适应'}</dd></div>
              <div><dt>消息数</dt><dd>{active?.messageCount ?? 0}</dd></div>
              {latestRun?.context?.diagnostics?.toolContext && (
                <div><dt>预计输入</dt><dd>{latestRun.context.diagnostics.toolContext.estimatedTokens.toLocaleString()} / {latestRun.context.diagnostics.toolContext.inputTokens.toLocaleString()} Tokens</dd></div>
              )}
            </dl>

            <ContextUsage diagnostics={latestRun?.context?.diagnostics} />
            {latestRun?.context ? (
              <div className="project-context-details">
                <h4>请求准备记录</h4>
                <dl className="kv compact-kv">
                  {latestRun.context.diagnostics?.contextWindow && (
                    <div><dt>上下文窗口</dt><dd>{latestRun.context.diagnostics.contextWindow.toLocaleString()} Tokens · {
                      latestRun.context.diagnostics.estimatedWindow ? '估算'
                        : latestRun.context.diagnostics.windowSource === 'manual' ? '手动配置' : '供应商声明'
                    }</dd></div>
                  )}
                  {latestRun.context.diagnostics?.outputReserve && (
                    <div><dt>输出预留</dt><dd>{latestRun.context.diagnostics.outputReserve.toLocaleString()} Tokens</dd></div>
                  )}
                  {!!latestRun.context.diagnostics?.toolContext?.appendedPrefixTokens && (
                    <div><dt>沿用前缀</dt><dd>约 {latestRun.context.diagnostics.toolContext.appendedPrefixTokens.toLocaleString()} Tokens（本地估算）</dd></div>
                  )}
                  <div><dt>历史消息</dt><dd>{latestRun.context.historyCount ?? 0} 条</dd></div>
                  <div><dt>附件</dt><dd>{latestRun.context.attachmentCount ?? 0} 个</dd></div>
                  <div><dt>长期记忆</dt><dd>{latestRun.context.memoryCount ?? 0} 条</dd></div>
                  <div><dt>工具</dt><dd>{latestRun.context.toolsEnabled ? (latestRun.context.toolActions?.join('、') || '已启用') : '未启用'}</dd></div>
                </dl>

                {(latestRun.context.attachments?.length ?? 0) > 0 && (
                  <div className="context-section">
                    <b>附件</b>
                    {latestRun.context.attachments?.map(item => (
                      <span key={item.id || item.name} className="context-chip" title={item.relativePath || item.name}>
                        {item.name}{item.part && ` · 第 ${item.part}/${item.partCount} 段`}
                      </span>
                    ))}
                  </div>
                )}

                {(latestRun.context.memories?.length ?? 0) > 0 && (
                  <div className="context-section">
                    <b>命中记忆</b>
                    {latestRun.context.memories?.map(item => (
                      <p key={item.id} className="context-memory">{item.content}</p>
                    ))}
                  </div>
                )}

                {latestRun.context.systemPromptPreview && (
                  <details className="context-prompt">
                    <summary>系统与工具提示词{latestRun.context.systemPromptTruncated ? '（预览截断）' : ''}</summary>
                    <pre>{latestRun.context.systemPromptPreview}</pre>
                  </details>
                )}
              </div>
            ) : (
              <div className="artifact-empty">
                <b>发送后显示上下文明细</b>
              </div>
            )}
            <button className="full-width-secondary" onClick={openProvider}>管理模型配置</button>
          </div>
        )}

        {inspectorOpen && inspectorTab === 'artifacts' && (
          <div className="inspector-panel">
            <h3>产物与变更</h3>
            <ProjectArtifactList
              key={active?.id}
              conversationId={active?.id || ''}
              artifacts={runArtifacts}
              selected={artifact?.conversationId === active?.id ? artifact : null}
              emptyHint={mode === 'craft'
                ? '仅记录已确认路径的文件和目录'
                : '切换到执行模式可在授权目录中创建文件'}
            />
            <button className="full-width-secondary" onClick={() => navigate('/settings', { state: { from: '/projects', section: 'permissions' } })}>权限设置</button>
          </div>
        )}
      </aside>
      <ColumnResizer side="right" panels={panels} label="任务详情宽度" />

      {renameTarget && (
        <ConversationRenameDialog
          conversation={renameTarget}
          saving={renameMutation.isPending}
          error={renameMutation.error instanceof Error ? renameMutation.error.message : undefined}
          onClose={() => {
            if (!renameMutation.isPending) setRenameTarget(null);
          }}
          onSubmit={title => renameMutation.mutate({ id: renameTarget.id, title })}
        />
      )}
    </div>
  );
}
