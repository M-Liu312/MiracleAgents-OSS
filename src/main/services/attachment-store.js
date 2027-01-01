'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { nativeImage } = require('electron');
const { isUtf8 } = require('node:buffer');
const { readVersion, readWithTimeout } = require('./file-read');

const MAX_FILE_BYTES = 12 * 1024 * 1024;
const MAX_TEXT_BYTES = 64 * 1024 * 1024;
const PART_BYTES = 32 * 1024;
const CACHE_PARTS = 64;
const CACHE_TTL = 5 * 60 * 1000;
const {
  resolveContextBudget, estimateMessageTokens, estimateTextTokens, contextBudgetError, textWeight, tokensFromWeight
} = require('./context-budget');

function checkCancellation(signal) {
  if (signal?.aborted) {
    throw Object.assign(new Error('附件读取已取消。'), {
      code: 'CHAT_ABORTED', retryable: false
    });
  }
}
const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp']);
const TEXT_EXTENSIONS = new Set([
  '.txt', '.md', '.markdown', '.json', '.csv', '.tsv', '.log', '.xml', '.yaml', '.yml',
  '.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs', '.py', '.java', '.go', '.rs', '.c', '.cpp',
  '.h', '.hpp', '.cs', '.php', '.rb', '.sql', '.html', '.css', '.scss', '.sh', '.ps1', '.bat',
  '.ini', '.conf', '.env', '.vue'
]);

function createAttachmentId() {
  return `att-${crypto.randomUUID()}`;
}

function safeFileName(name) {
  const base = path.basename(String(name || 'attachment'))
    .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
  return base || 'attachment';
}

function mimeFromExtension(ext) {
  const map = {
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
    '.gif': 'image/gif',
    '.bmp': 'image/bmp',
    '.txt': 'text/plain;charset=utf-8',
    '.md': 'text/markdown;charset=utf-8',
    '.json': 'application/json;charset=utf-8',
    '.csv': 'text/csv;charset=utf-8',
    '.pdf': 'application/pdf',
    '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    '.xls': 'application/vnd.ms-excel',
    '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation'
  };
  return map[ext.toLowerCase()] || 'application/octet-stream';
}

function textParts(size) {
  const partCount = Math.max(1, Math.ceil(size / PART_BYTES));
  return {
    ...(partCount > 1 ? { partCount } : {}),
    ...(size > MAX_FILE_BYTES ? { requiresPart: true } : {})
  };
}

function changedAttachment() {
  return Object.assign(new Error('读取期间附件已变化，请重新导入。'), { code: 'ATTACHMENT_CHANGED' });
}

async function verifyAttachment(filePath, version, signal) {
  checkCancellation(signal);
  const current = await fs.promises.stat(filePath, { bigint: true });
  checkCancellation(signal);
  if (version !== readVersion(current)) throw changedAttachment();
}

function attachmentError(error) {
  switch (error.code) {
    case 'ENOSPC': return '磁盘空间不足。';
    case 'EACCES':
    case 'EPERM': return '没有读取或保存权限。';
    case 'ENOENT': return '文件已移动或不存在。';
    default: return error.code || error.path ? '附件处理失败，请重新选择。' : error.message;
  }
}

async function copyAttachment(sourcePath, staging, stat, signal, onProgress) {
  const source = await fs.promises.open(sourcePath, 'r');
  try {
    const buffer = Buffer.allocUnsafe(Math.min(stat.size, 256 * 1024));
    let loaded = 0;
    let lastUpdate = 0;
    while (loaded < stat.size) {
      checkCancellation(signal);
      const { bytesRead } = await source.read(buffer, 0, Math.min(buffer.length, stat.size - loaded));
      if (!bytesRead) break;
      checkCancellation(signal);
      await staging.writeFile(buffer.subarray(0, bytesRead));
      loaded += bytesRead;
      const now = Date.now();
      if (now - lastUpdate >= 100 && loaded < stat.size) {
        lastUpdate = now;
        onProgress(loaded);
      }
    }
    checkCancellation(signal);
    const after = await source.stat();
    if (loaded !== stat.size || after.size !== stat.size || after.mtimeMs !== stat.mtimeMs ||
        after.ino !== stat.ino || after.dev !== stat.dev) {
      throw new Error('文件在导入期间发生变化，请重新选择。');
    }
    onProgress(loaded);
  } finally {
    await source.close();
  }
}

async function thumbnailDataUrl(service, file, signal) {
  try {
    const icon = await service.createThumbnailFromPath(file, { width: 160, height: 160 });
    if (!signal?.aborted && icon && !icon.isEmpty()) {
      return 'data:image/jpeg;base64,' + icon.toJPEG(80).toString('base64');
    }
  } catch {
    // 缺少预览解码器时仍可使用原图。
  }
}

async function waitForThumbnail(preview, signal) {
  if (!signal) return preview;
  checkCancellation(signal);
  const canceled = Promise.withResolvers();
  const stop = () => canceled.resolve(null);
  signal.addEventListener('abort', stop, { once: true });
  try {
    return await Promise.race([preview, canceled.promise]);
  } finally {
    signal.removeEventListener('abort', stop);
  }
}

async function removeStaging(file, pendingPreview) {
  try {
    await fs.promises.rm(file, { force: true });
  } catch (error) {
    if (!pendingPreview || !['EBUSY', 'EPERM', 'EACCES'].includes(error.code)) throw error;
    // Windows 的解码器可能暂时占用文件。等它释放后再清理一次，不阻塞用户取消。
    void pendingPreview.then(() => fs.promises.rm(file, { force: true }))
      .catch(cause => console.warn('[attachment] 暂存文件清理失败', cause.code));
  }
}

class AttachmentStore {
  constructor(userDataPath, imageService = nativeImage) {
    this.imageService = imageService;
    this.rootDir = path.resolve(userDataPath, 'attachments');
    this.parts = new Map();
    this.pendingParts = new Map();
  }

  resolve(relativePath) {
    const normalized = String(relativePath || '').replace(/^[/\\]+/, '');
    const fullPath = path.resolve(this.rootDir, normalized);
    if (!fullPath.startsWith(`${this.rootDir}${path.sep}`) && fullPath !== this.rootDir) {
      throw new Error('附件路径不在允许的数据目录内。');
    }
    return fullPath;
  }

  async resolveSaved(relativePath) {
    const filePath = this.resolve(relativePath);
    const root = await fs.promises.realpath(this.rootDir);
    const actual = await fs.promises.realpath(filePath);
    if (path.dirname(actual) !== path.join(root, 'pending') || path.dirname(filePath) !== this.resolve('pending')) {
      throw new Error('只能访问已导入的附件。');
    }
    return actual;
  }

  async prepareDirectories() {
    const staging = this.resolve('.staging');
    const pending = this.resolve('pending');
    await Promise.all([fs.promises.mkdir(pending, { recursive: true }), fs.promises.mkdir(staging, { recursive: true })]);
    const root = await fs.promises.realpath(this.rootDir);
    if (await fs.promises.realpath(staging) !== path.join(root, '.staging')
        || await fs.promises.realpath(pending) !== path.join(root, 'pending')) {
      throw new Error('附件保存目录已变化。');
    }
    if (this.cleaned) return;
    const cutoff = Date.now() - 86400000;
    const entries = await fs.promises.readdir(staging, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile() || !/^att-[a-f0-9-]{36}\.(?:part|png|jpe?g|webp|gif|bmp)$/.test(entry.name)) continue;
      const target = path.join(staging, entry.name);
      const stat = await fs.promises.stat(target).catch(() => null);
      if (stat && stat.mtimeMs < cutoff) await fs.promises.rm(target, { force: true });
    }
    this.cleaned = true;
  }

  async importFile(sourcePath, { signal, onProgress } = {}) {
    checkCancellation(signal);
    const stat = await fs.promises.stat(sourcePath);
    if (!stat.isFile()) throw new Error('只能选择文件。');
    const ext = path.extname(sourcePath).toLowerCase();
    const kind = IMAGE_EXTENSIONS.has(ext) ? 'image' : TEXT_EXTENSIONS.has(ext) ? 'text' : 'file';
    const limit = kind === 'text' ? MAX_TEXT_BYTES : MAX_FILE_BYTES;
    if (stat.size > limit) throw new Error(`附件超过 ${limit / 1024 / 1024} MiB 限制。`);

    const id = createAttachmentId();
    const name = safeFileName(sourcePath);
    const relativePath = `pending/${id}-${name}`;
    const target = this.resolve(relativePath);
    const staging = this.resolve(`.staging/${id}${kind === 'image' ? ext : '.part'}`);
    await this.prepareDirectories();
    checkCancellation(signal);
    const attachment = {
      id, name, size: stat.size, ext, kind, mimeType: mimeFromExtension(ext), relativePath,
      ...(kind === 'text' ? textParts(stat.size) : {})
    };
    const output = await fs.promises.open(staging, 'wx');
    let preview;
    try {
      try {
        await copyAttachment(sourcePath, output, stat, signal,
          loaded => onProgress?.({ name, loaded, size: stat.size }));
      } finally {
        await output.close();
      }
      checkCancellation(signal);
      if (kind === 'image' && this.imageService?.createThumbnailFromPath) {
        preview = thumbnailDataUrl(this.imageService, staging, signal);
        const url = await waitForThumbnail(preview, signal);
        if (url) attachment.thumbnailDataUrl = url;
      }
      checkCancellation(signal);
      await fs.promises.rename(staging, target);
      return attachment;
    } catch (error) {
      await removeStaging(staging, signal?.aborted && preview);
      checkCancellation(signal);
      throw error;
    }
  }

  async importPaths(filePaths = [], { signal, onProgress, remaining = 12 } = {}) {
    const result = [];
    const unique = [...new Set(filePaths)];
    if (unique.length > remaining) throw new Error(`每条消息最多 12 份附件，还能添加 ${Math.max(0, remaining)} 份。`);
    try {
      for (const [index, filePath] of unique.entries()) {
        checkCancellation(signal);
        try {
          result.push(await this.importFile(filePath, {
            signal,
            onProgress: progress => onProgress?.({ ...progress, index, total: unique.length })
          }));
        } catch (error) {
          checkCancellation(signal);
          result.push({
            id: createAttachmentId(), name: path.basename(String(filePath || '未命名文件')),
            kind: 'error', error: attachmentError(error)
          });
        }
      }
      checkCancellation(signal);
      return result;
    } catch (error) {
      await Promise.all(result.filter(item => item.relativePath)
        .map(item => fs.promises.rm(this.resolve(item.relativePath), { force: true })));
      throw error;
    }
  }

  sanitizeAttachment(input = {}) {
    if (!input || typeof input !== 'object') return null;
    if (input.kind === 'error') {
      return {
        id: String(input.id || createAttachmentId()),
        name: String(input.name || '读取失败'),
        kind: 'error',
        error: String(input.error || '文件读取失败')
      };
    }
    if (!input.relativePath) return null;
    const kind = ['image', 'text', 'file'].includes(input.kind) ? input.kind : 'file';
    const size = Number.isSafeInteger(input.size) && input.size >= 0 ? input.size : 0;
    const part = input.part;
    if (kind === 'text' && (part != null || size > MAX_FILE_BYTES)
        && (!Number.isSafeInteger(part) || part < 1 || part > Math.ceil(size / PART_BYTES))) {
      throw new Error('请为文本附件选择有效的分段。');
    }
    return {
      id: String(input.id || createAttachmentId()),
      name: String(input.name || path.basename(input.relativePath)),
      size,
      ...(kind === 'text' ? textParts(size) : {}),
      ...(kind === 'text' && part != null ? { part } : {}),
      ext: String(input.ext || path.extname(input.name || '')).slice(0, 16),
      mimeType: String(input.mimeType || mimeFromExtension(path.extname(input.name || ''))),
      kind,
      relativePath: String(input.relativePath),
      ...(typeof input.thumbnailDataUrl === 'string' && input.thumbnailDataUrl.startsWith('data:image/')
        ? { thumbnailDataUrl: input.thumbnailDataUrl.slice(0, 500000) }
        : {})
    };
  }

  async readDataUrl(attachment, signal) {
    checkCancellation(signal);
    const filePath = await this.resolveSaved(attachment.relativePath);
    checkCancellation(signal);
    const stat = await fs.promises.stat(filePath, { bigint: true });
    if (!stat.isFile() || stat.size > MAX_FILE_BYTES) throw new Error('图片大小或类型无效。');
    const buffer = await fs.promises.readFile(filePath, { signal });
    await verifyAttachment(filePath, readVersion(stat), signal);
    return `data:${attachment.mimeType || mimeFromExtension(path.extname(filePath))};base64,${buffer.toString('base64')}`;
  }

  async readPart(handle, size, index) {
    const offset = index * PART_BYTES;
    // 一个 UTF-8 字符最多占 4 字节。跨界字符归前一段，后一段跳过已解码的续字节。
    const bytes = Buffer.allocUnsafe(Math.min(PART_BYTES + 3, size - offset));
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, offset);
    if (bytesRead !== bytes.length) throw changedAttachment();
    let start = 0;
    while (index > 0 && start < Math.min(3, bytesRead) && (bytes[start] & 0xc0) === 0x80) start++;
    let end = Math.min(PART_BYTES, bytesRead);
    while (end < bytesRead && (bytes[end] & 0xc0) === 0x80) end++;
    const data = bytes.subarray(start, end);
    if (!isUtf8(data)) throw new Error('请将文本转为 UTF-8 后再导入。');
    return data.toString('utf8');
  }

  async cachedPart(handle, version, size, index, signal, verifyContent) {
    const key = version + ':' + index;
    const hit = this.parts.get(key);
    this.parts.delete(key);
    // 恢复检查点时要核对原文。等长覆盖可能共用文件时间戳，不能使用缓存或复用在途读取。
    if (verifyContent) {
      const text = await this.readPart(handle, size, index);
      checkCancellation(signal);
      return { text, tokens: estimateTextTokens(text) };
    }
    if (hit && hit.expires > Date.now()) {
      this.parts.set(key, hit);
      return hit;
    }
    let pending = this.pendingParts.get(key);
    if (!pending) {
      pending = { readers: 0, result: this.readPart(handle, size, index).then(text => {
        if (!pending.readers) return;
        const entry = { text, tokens: estimateTextTokens(text), expires: Date.now() + CACHE_TTL };
        if (this.parts.size >= CACHE_PARTS) this.parts.delete(this.parts.keys().next().value);
        this.parts.set(key, entry);
        return entry;
      }) };
      this.pendingParts.set(key, pending);
    }
    // 最后一位读者离开时立即允许重试，迟到的旧结果不能覆盖新缓存。
    pending.readers++;
    const leave = () => {
      if (--pending.readers === 0) this.pendingParts.delete(key);
    };
    signal?.addEventListener('abort', leave, { once: true });
    try {
      const entry = await pending.result;
      checkCancellation(signal);
      return entry;
    } finally {
      signal?.removeEventListener('abort', leave);
      if (!signal?.aborted) leave();
    }
  }

  async readText(attachment, signal, available = Infinity, verifyContent = false) {
    checkCancellation(signal);
    const filePath = await this.resolveSaved(attachment.relativePath);
    checkCancellation(signal);
    const handle = await fs.promises.open(filePath, 'r');
    try {
      checkCancellation(signal);
      const stat = await handle.stat({ bigint: true });
      const size = Number(stat.size);
      const count = Math.max(1, Math.ceil(size / PART_BYTES));
      const part = attachment.part;
      if (!stat.isFile() || size > MAX_TEXT_BYTES) throw new Error('附件大小或类型无效。');
      if ((part != null || size > MAX_FILE_BYTES) &&
          (!Number.isSafeInteger(part) || part < 1 || part > count || size !== attachment.size)) {
        throw new Error('附件分段已失效，请重新选择。');
      }
      const version = readVersion(stat);
      const chunks = [];
      let minimum = 0;
      for (let i = part ? part - 1 : 0; i < (part || count); i++) {
        checkCancellation(signal);
        const entry = await this.cachedPart(handle, filePath + ':' + version, size, i, signal, verifyContent);
        // 逐段舍去向上取整的误差，只在确定超限时提前停止。最终仍按完整消息精算。
        minimum += Math.max(0, entry.tokens - 1);
        if (minimum > available) {
          const error = contextBudgetError(minimum, available, { attachment: minimum });
          error.message = `附件“${attachment.name}”已读部分至少需要 ${minimum} Tokens，剩余预算 ${available} Tokens。请选择单段发送或缩小附件。`;
          throw error;
        }
        chunks.push(entry.text);
      }
      await verifyAttachment(filePath, version, signal);
      return chunks.join('');
    } finally {
      await handle.close();
    }
  }

  buildUserContent(message = {}, options = {}) {
    return readWithTimeout(active => this.assembleUserContent(message, active, options), options.signal,
      () => Object.assign(new Error('附件读取超时，请检查磁盘连接后重试。'), { code: 'ATTACHMENT_TIMEOUT' }));
  }

  async assembleUserContent(message, signal, {
    budget = resolveContextBudget(), maxMessageTokens = budget.inputTokens, verifyContent = false
  } = {}) {
    checkCancellation(signal);
    if (!Number.isSafeInteger(maxMessageTokens) || maxMessageTokens < 0) {
      throw new TypeError('附件消息预算无效。');
    }
    const text = String(message.content || '').trim();
    const content = [{ type: 'text', text: '' }];
    const parts = text ? [text] : [];
    const separator = '\n\n';
    const separatorWeight = textWeight(separator);
    let weight = textWeight(text);
    const MAX_IMAGES = 6;

    // 分隔符阻断跨段字符。先累加整数权重，按整段正文取整，避免逐份舍入误差。
    const appendNote = note => {
      if (parts.length) weight += separatorWeight;
      weight += textWeight(note);
      parts.push(note);
    };

    const checkBudget = (pendingTextTokens = 0) => {
      const required = estimateMessageTokens({ role: 'user', content }, budget) + pendingTextTokens;
      if (required > maxMessageTokens) {
        throw contextBudgetError(required, maxMessageTokens, { attachment: required });
      }
      return maxMessageTokens - required;
    };

    for (const attachment of message.attachments || []) {
      checkCancellation(signal);
      // 在下一次磁盘读取前检查已组装的内容，不提前计入空消息占位文字。
      const available = checkBudget(tokensFromWeight(weight));
      if (!attachment || attachment.kind === 'error') {
        appendNote(`附件“${attachment?.name || '未知文件'}”未能读取：${attachment?.error || '未知错误'}`);
        continue;
      }

      try {
        if (attachment.kind === 'image') {
          if (content.length - 1 >= MAX_IMAGES) {
            appendNote(`图片“${attachment.name}”未送入模型：单条消息最多附带 ${MAX_IMAGES} 张图片。`);
            continue;
          }
          const dataUrl = await this.readDataUrl(attachment, signal);
          checkCancellation(signal);
          content.push({ type: 'image', dataUrl, mimeType: attachment.mimeType });
        } else if (attachment.kind === 'text') {
          const body = await this.readText(attachment, signal, available, verifyContent);
          checkCancellation(signal);
          appendNote([
            attachment.part
              ? `<attachment name="${attachment.name}" type="text" part="${attachment.part}/${attachment.partCount}">`
              : `<attachment name="${attachment.name}" type="text">`,
            body,
            '</attachment>'
          ].join('\n'));
        } else {
          appendNote(`附件“${attachment.name}”（${attachment.mimeType || '二进制文件'}，${attachment.size || 0} bytes）已保存；当前版本尚未解析 PDF/Office/压缩包等二进制内容，不能声称已读取其内部文字。`);
        }
      } catch (error) {
        checkCancellation(signal);
        if (['CHAT_ABORTED', 'CONTEXT_BUDGET_EXCEEDED', 'ATTACHMENT_CHANGED'].includes(error?.code)) throw error;
        appendNote(`附件“${attachment.name}”读取失败：${attachmentError(error)}`);
      }
    }

    checkCancellation(signal);
    content[0].text = parts.length ? parts.join(separator)
      : content.length > 1 ? '请查看并处理所附图片。' : '请处理以上附件信息。';
    checkBudget();
    return content;
  }
}

module.exports = { AttachmentStore, MAX_FILE_BYTES, MAX_TEXT_BYTES, PART_BYTES, TEXT_EXTENSIONS, IMAGE_EXTENSIONS };
