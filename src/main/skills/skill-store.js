'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { createSkillSession } = require('./skill-session');

function validId(id) {
  return typeof id === 'string' && id && !/[\\/:\0]|[. ]$/.test(id) && !id.startsWith('.');
}

function slugify(name) {
  const base = String(name || 'skill')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return base || `skill-${crypto.randomUUID().slice(0, 8)}`;
}

function parseFrontmatter(markdown) {
  const text = String(markdown || '');
  const match = text.match(/^---\s*\n([\s\S]*?)\n---\s*\n?/);
  const meta = {};
  if (match) {
    for (const line of match[1].split(/\r?\n/)) {
      const pair = line.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
      if (!pair) continue;
      let value = pair[2].trim();
      if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
        value = value.slice(1, -1);
      }
      meta[pair[1]] = value;
    }
  }
  const body = match ? text.slice(match[0].length) : text;
  const description = meta.description
    || body.split(/\r?\n/).map(line => line.replace(/^#+\s*/, '').trim()).find(Boolean)
    || '';
  return {
    name: meta.name || '',
    description: description.slice(0, 240),
    body
  };
}

class SkillStore {
  constructor(rootDir) {
    this.rootDir = rootDir;
    this.records = new Map();
    this.stateFile = path.join(rootDir, 'skills-state.json');
    fs.mkdirSync(rootDir, { recursive: true });
    this.disabled = this.loadDisabled();
  }

  loadDisabled() {
    try {
      const { version = 1, disabled } = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'));
      if (version !== 1 || !disabled || typeof disabled !== 'object' || Array.isArray(disabled)
        || Object.values(disabled).some(value => typeof value !== 'boolean')) return null;
      return disabled;
    } catch (error) {
      return error.code === 'ENOENT' ? {} : null;
    }
  }

  persistState(disabled) {
    const next = { version: 1, disabled };
    const tmp = this.stateFile + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2), { encoding: 'utf8', flush: true });
    fs.renameSync(tmp, this.stateFile);
    this.disabled = disabled;
  }

  skillDir(id) {
    if (!validId(id)) {
      throw new Error('技能标识不合法。');
    }
    return path.join(this.rootDir, id);
  }

  readRecord(id) {
    const dir = this.skillDir(id);
    const file = path.join(dir, 'SKILL.md');
    if (!fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return null;
    const stat = fs.lstatSync(file, { throwIfNoEntry: false, bigint: true });
    if (!stat?.isFile() || stat.nlink !== 1n) return null;
    const revision = [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
    const cached = this.records.get(id);
    if (cached?.revision === revision) return cached;
    const markdown = fs.readFileSync(file, 'utf8');
    const parsed = parseFrontmatter(markdown);
    const record = {
      revision, body: parsed.body.trim(),
      skill: { id, name: parsed.name || id, description: parsed.description,
        updatedAt: stat.mtime.toISOString(), path: file, markdown }
    };
    this.records.delete(id);
    if (stat.size <= 2n * 1024n * 1024n) {
      if (this.records.size >= 32) this.records.delete(this.records.keys().next().value);
      this.records.set(id, record);
    }
    return record;
  }

  readSkill(id) {
    const record = this.readRecord(id);
    return record ? { ...record.skill, enabled: this.disabled !== null && this.disabled[id] !== true } : null;
  }

  list(allowed) {
    if (!fs.existsSync(this.rootDir)) return [];
    return fs.readdirSync(this.rootDir, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && !entry.name.startsWith('.')
        && (!allowed || (this.disabled && allowed.has(entry.name) && this.disabled[entry.name] !== true)))
      .map(entry => this.readSkill(entry.name))
      .filter(Boolean)
      .sort((a, b) => Number(b.updatedAt.localeCompare(a.updatedAt)));
  }

  create(input = {}) {
    const name = String(input.name || '新技能').trim().slice(0, 80);
    const description = String(input.description || '').trim().slice(0, 240);
    const id = `${slugify(name)}-${crypto.randomUUID().slice(0, 8)}`;
    const markdown = [
      '---',
      `name: ${name}`,
      `description: ${description || '描述这个技能适用的任务和输出要求。'}`,
      '---',
      '',
      `# ${name}`,
      '',
      '## 适用场景',
      '',
      '- ',
      '',
      '## 执行要求',
      '',
      '1. ',
      '',
      '## 输出格式',
      '',
      '- '
    ].join('\n');
    fs.mkdirSync(this.skillDir(id));
    fs.writeFileSync(path.join(this.skillDir(id), 'SKILL.md'), markdown, 'utf8');
    return this.readSkill(id);
  }

  saveMarkdown(id, markdown) {
    const existing = this.readSkill(id);
    if (!existing) throw new Error('技能不存在。');
    fs.writeFileSync(path.join(this.skillDir(id), 'SKILL.md'), String(markdown || ''), 'utf8');
    this.records.delete(id);
    return this.readSkill(id);
  }

  setEnabled(id, enabled) {
    if (!this.disabled) throw new Error('请修复技能目录中的 skills-state.json 后重启。');
    if (!this.readSkill(id)) throw new Error('技能不存在。');
    const disabled = { ...this.disabled, [id]: true };
    if (enabled) delete disabled[id];
    this.persistState(disabled);
    return this.readSkill(id);
  }

  delete(id, detach) {
    if (!this.readSkill(id)) throw new Error('技能不存在。');
    this.records.delete(id);
    const dir = this.skillDir(id);
    const removed = path.join(this.rootDir, '.removed-' + crypto.randomUUID());
    fs.renameSync(dir, removed);
    try {
      detach?.(id);
    } catch (error) {
      fs.renameSync(removed, dir);
      throw error;
    }
    fs.rmSync(removed, { recursive: true });
    if (this.disabled?.[id] === true) {
      const disabled = { ...this.disabled };
      delete disabled[id];
      this.persistState(disabled);
    }
    return { ok: true, id };
  }

  async importDirectory(sourceDir) {
    if (!sourceDir || !fs.existsSync(sourceDir)) throw new Error('技能目录不存在。');
    const stat = fs.lstatSync(sourceDir);
    if (stat.isSymbolicLink()) throw new Error('请选择实际技能目录，不支持链接。');
    if (!stat.isDirectory()) throw new Error('请选择包含 SKILL.md 的技能文件夹。');

    let source = sourceDir;
    if (!fs.existsSync(path.join(source, 'SKILL.md'))) {
      const children = fs.readdirSync(source, { withFileTypes: true })
        .filter(entry => entry.isDirectory() && fs.existsSync(path.join(source, entry.name, 'SKILL.md')));
      if (!children.length) throw new Error('所选目录中未找到 SKILL.md。');
      if (children.length > 1) throw new Error('存在多个技能，请直接选择要导入的技能目录。');
      source = path.join(source, children[0].name);
    }
    if (!fs.lstatSync(path.join(source, 'SKILL.md')).isFile()) throw new Error('SKILL.md 必须是普通文件，不能是链接。');
    const id = `${slugify(path.basename(source))}-${crypto.randomUUID().slice(0, 8)}`;
    const staging = await fs.promises.mkdtemp(path.join(this.rootDir, '.import-'));
    try {
      await fs.promises.cp(source, staging, {
        recursive: true,
        filter: async file => {
          const item = await fs.promises.lstat(file);
          if (!item.isDirectory() && !item.isFile()) throw new Error('技能目录不能包含链接或特殊文件。');
          return true;
        }
      });
      await fs.promises.rename(staging, this.skillDir(id));
    } catch (error) {
      await fs.promises.rm(staging, { recursive: true, force: true });
      throw error;
    }
    return this.readSkill(id);
  }

  session(ids = [], options = {}) {
    const records = [];
    if (this.disabled && Array.isArray(ids)) {
      for (const id of new Set(ids)) {
        if (!validId(id) || this.disabled[id] === true) continue;
        const record = this.readRecord(id);
        if (record) records.push(record);
      }
    }
    return createSkillSession(this, records, options);
  }

  enabledContent(ids, inputTokens) {
    return this.session(ids, { inputTokens }).content;
  }
}

module.exports = { SkillStore, parseFrontmatter, slugify };
