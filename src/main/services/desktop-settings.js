'use strict';

function applyDesktopSettings(contents, ui) {
  const zoom = [90, 100, 110, 125].includes(ui.zoom) ? ui.zoom : 100;
  contents.setZoomFactor(zoom / 100);
  contents.session.setSpellCheckerEnabled(ui.spellcheck !== false);
}

function notifyCompletion(window, type, Notification) {
  const body = type === 'done' ? '对话已完成' : type === 'run-completed' ? '团队任务已完成' : null;
  if (!body || !window || window.isDestroyed() || window.isFocused()) return;
  try {
    if (!Notification.isSupported()) return;
    const notice = new Notification({ title: 'MiracleAgents', body, silent: true });
    notice.on('click', () => {
      if (window.isDestroyed()) return;
      if (window.isMinimized()) window.restore();
      window.show();
      window.focus();
    });
    notice.show();
  } catch {
    // 系统通知不可用时，任务交付仍然有效。
  }
}

module.exports = { applyDesktopSettings, notifyCompletion };
