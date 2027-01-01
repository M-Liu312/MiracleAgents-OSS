'use strict';

const path = require('node:path');
const os = require('node:os');
const { app, BrowserWindow, safeStorage, Notification } = require('electron');
const { ConfigStore } = require('./services/config-store');
const { applyDesktopSettings, notifyCompletion } = require('./services/desktop-settings');
const { createProfileStorage } = require('./services/profile-storage');
const { UsageStore } = require('./services/usage-store');
const { createMeteredModelClient } = require('./services/model-meter');
const { modelRequestScheduler } = require('./services/model-request-scheduler');
const { directChat } = require('./adapters/model-direct');
const { parseCliArgs, runProvisioning, writeProvisionResult } = require('./services/installer-provision');
const { ProjectChatStore } = require('./services/project-store');
const { TeamStore } = require('./team/team-store');
const { TeamOrchestrator } = require('./team/orchestrator');
const { MemoryStore } = require('./memory/memory-store');
const { SkillStore } = require('./skills/skill-store');
const { AutomationStore } = require('./automation/automation-store');
const { AutomationEngine } = require('./automation/automation-engine');
const { PermissionStore } = require('./permissions/permission-store');
const { PermissionService } = require('./permissions/permission-service');
const { FileTools } = require('./permissions/file-tools');
const { CommandTools } = require('./permissions/command-tools');
const { McpStore } = require('./mcp/mcp-store');
const { McpManager } = require('./mcp/mcp-manager');
const { createRuntimePaths } = require('./services/runtime-paths');
const { MetaBotSupervisor } = require('./metabot/metabot-supervisor');
const { registerIpc } = require('./ipc/register-ipc');
const { createTeamEventSink } = require('./ipc/team-ipc');

const cliArgs = parseCliArgs(process.argv);
const overrideDataDir = typeof cliArgs.dataDir === 'string' && cliArgs.dataDir.trim()
  ? cliArgs.dataDir.trim()
  : (process.env.MIRACLEAGENTS_DATA_DIR || '').trim();
if (overrideDataDir) {
  app.setPath('userData', path.resolve(overrideDataDir));
}

let mainWindow = null;
let store = null;
let usageStore = null;
let modelClient = null;
let projectStore = null;
let teamStore = null;
let memoryStore = null;
let skillStore = null;
let automationStore = null;
let automationEngine = null;
let permissionStore = null;
let permissionService = null;
let fileTools = null;
let commandTools = null;
let mcpStore = null;
let mcpManager = null;
let orchestrator = null;
let metabotSupervisor = null;
let paths = null;
let runtimeShuttingDown = false;

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 1120,
    minHeight: 720,
    show: false,
    backgroundColor: '#f5f5f7',
    title: 'MiracleAgents NG',
    webPreferences: {
      preload: path.join(__dirname, '../preload/preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });

  mainWindow.webContents.on('did-finish-load', () => {
    applyDesktopSettings(mainWindow.webContents, store.data.ui);
  });
  mainWindow.once('ready-to-show', () => {
    if (store.data.ui.startMaximized !== false) mainWindow.maximize();
    mainWindow.show();
  });

  const devUrl = process.env.VITE_DEV_SERVER_URL;
  if (devUrl) {
    mainWindow.loadURL(devUrl);
  } else {
    mainWindow.loadFile(path.join(__dirname, '../../dist/renderer/index.html'));
  }

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

app.whenReady().then(async () => {
  if (process.platform === 'win32') app.setAppUserModelId('com.miracleagents.ng');
  paths = createRuntimePaths(app);
  const storage = createProfileStorage(safeStorage, paths.userData());
  store = new ConfigStore(paths.userData(), storage);
  usageStore = new UsageStore(paths.dataFile('model-usage.json'));
  modelClient = createMeteredModelClient({
    usageStore,
    resolvePricing: (providerId, model) => store.getModelPricing(providerId, model)
  });

  if (cliArgs.provision) {
    try {
      const result = await runProvisioning({
        inputPath: String(cliArgs.provision),
        resultPath: cliArgs.provisionResult ? String(cliArgs.provisionResult) : '',
        store,
        testChat: directChat
      });
      app.exit(result.ok || result.skipped ? 0 : 1);
    } catch (error) {
      writeProvisionResult(cliArgs.provisionResult ? String(cliArgs.provisionResult) : '', {
        ok: false,
        message: error?.message || '安装引导配置失败。'
      });
      app.exit(1);
    }
    return;
  }

  projectStore = new ProjectChatStore(paths.dataFile('project-chats.json'));
  teamStore = new TeamStore(paths.dataFile('team.json'), usageStore, storage);
  memoryStore = new MemoryStore(paths.dataFile('memories.json'));
  skillStore = new SkillStore(paths.skillsDir());
  automationStore = new AutomationStore(paths.dataFile('automations.json'));
  permissionStore = new PermissionStore(paths.dataFile('permissions.json'));
  permissionService = new PermissionService({
    store: permissionStore,
    sandboxDir: paths.workspaceDir(),
    homeDir: os.homedir(),
    protectedWritePaths: [paths.userData()]
  });
  fileTools = new FileTools({ permissions: permissionService });
  commandTools = new CommandTools({
    fileTools,
    permissions: permissionService,
    sandboxDir: paths.workspaceDir()
  });
  mcpStore = await McpStore.open(paths.dataFile('mcp-servers.json'), storage);
  mcpManager = new McpManager({
    store: mcpStore,
    permissions: permissionService,
    eventSink: (type, data) => {
      for (const window of BrowserWindow.getAllWindows()) {
        if (!window.isDestroyed()) window.webContents.send('mcp:event', { type, ...data });
      }
    }
  });
  orchestrator = new TeamOrchestrator({
    projectStore,
    store: teamStore,
    usageStore,
    memoryStore,
    skillStore,
    fileTools,
    commandTools,
    mcpManager,
    getConfig: () => store.getModelRequestConfig(),
    resolveConfig: override => store.resolveRequestConfig(override),
    directChatImpl: modelClient.directChat,
    streamChatImpl: modelClient.streamChat
  });
  automationEngine = new AutomationEngine({
    store: automationStore,
    orchestrator,
    teamStore,
    eventSink: createTeamEventSink((type, data) => {
      const channel = String(type).startsWith('automation-') ? 'automation:event' : 'team:event';
      if (type === 'run-completed' && store.data.ui.notifyCompletion === true) {
        notifyCompletion(mainWindow, type, Notification);
      }
      for (const window of BrowserWindow.getAllWindows()) {
        if (!window.isDestroyed() && !window.webContents.isDestroyed()) window.webContents.send(channel, { type, ...data });
      }
    })
  });
  metabotSupervisor = new MetaBotSupervisor({
    paths,
    getModelConfig: () => store.resolveRequestConfig(),
    chat: modelClient.directChat,
    logger: console
  });
  registerIpc({
    store,
    usageStore,
    modelClient,
    projectStore,
    teamStore,
    memoryStore,
    skillStore,
    automationStore,
    automationEngine,
    permissionStore,
    permissionService,
    fileTools,
    commandTools,
    mcpStore,
    mcpManager,
    orchestrator,
    metabotSupervisor,
    paths
  });
  automationEngine.start();
  createWindow();
  mcpManager.startAutoStartServers().catch(error => {
    console.error('[mcp] 自动连接失败:', error.message);
  });

  if (process.env.MIRACLEAGENTS_METABOT_AUTOSTART !== '0') {
    setTimeout(() => {
      metabotSupervisor?.start().catch(error => {
        console.warn('[metabot] 内置运行时自动启动失败:', error?.message || error);
      });
    }, 1800);
  }

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('before-quit', async (event) => {
  if (runtimeShuttingDown) return;
  runtimeShuttingDown = true;
  event.preventDefault();
  modelRequestScheduler.close();
  await commandTools?.shutdown();

  try {
    if (mcpManager) await mcpManager.stopAll();
  } catch {}
  try {
    await metabotSupervisor?.stopAll();
  } catch {}

  automationEngine?.stop();
  permissionService?.cancelAll();
  usageStore?.finalize();
  memoryStore?.finalize();
  automationStore?.finalize();
  permissionStore?.finalize();
  app.quit();
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
