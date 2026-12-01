import { MarkdownView, Notice, Plugin, TFile, parseLinktext } from 'obsidian';
import type { CachedMetadata } from 'obsidian';
import { applyEdits, invertEdits, parseNote, planNote } from './notes';
import type { Edit, NoteLink } from './notes';
import { Preview } from './preview';
import type { PreviewRow } from './preview';

type LinkGraph = Map<string, Set<string>>;

interface FilePlan extends PreviewRow {
  before: string;
  after: string;
}

interface UndoEntry {
  path: string;
  beforeHash: string;
  afterHash: string;
  edits: Edit[];
}

interface UndoGroup {
  entries: UndoEntry[];
  kind: '批量' | '自动';
}

interface PluginData {
  paused: boolean;
  history: UndoGroup[];
}

const EMPTY = new Set<string>();
const READ_LIMIT = 16;
const HISTORY_LIMIT = 10;

async function digest(text: string): Promise<string> {
  const bytes = new TextEncoder().encode(text);
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function equivalent(first: ReadonlySet<string>, second: ReadonlySet<string>): boolean {
  return first.size === second.size && [...first].every((path) => second.has(path));
}

export default class ManagedReciprocalLinks extends Plugin {
  private data: PluginData = { paused: false, history: [] };
  private readonly links = new Map<string, NoteLink[]>();
  private readonly pending = new Set<string>();
  private readonly touched = new Set<string>();
  private readonly expectedWrites = new Map<string, string>();
  private referencesByTarget = new Map<string, Map<string, Set<string>>>();
  private readonly deletedReferences = new Map<string, Set<string>>();
  private incoming: LinkGraph | undefined;
  private indexComplete = false;
  private revision = 0;
  private timer: number | undefined;
  private ready = false;
  private busy = false;
  private closed = false;
  private preview: Preview | undefined;

  async onload(): Promise<void> {
    const saved = await this.loadData() as Partial<PluginData> | null;
    this.data = { paused: saved?.paused === true, history: Array.isArray(saved?.history) ? saved.history : [] };
    this.addCommand({
      id: 'preview-vault',
      name: '预览并补建全库互链',
      callback: () => void this.run(() => this.withProgress('正在扫描全库互链…', () => this.previewVault())),
    });
    this.addCommand({
      id: 'undo',
      name: '撤销最近一次互链写入',
      callback: () => void this.run(() => this.withProgress('正在撤销互链写入…', () => this.undo())),
    });
    this.addCommand({ id: 'pause', name: '暂停自动互链', callback: () => void this.run(() => this.setPaused(true)) });
    this.addCommand({ id: 'resume', name: '恢复自动互链', callback: () => void this.run(() => this.setPaused(false)) });
    this.app.workspace.onLayoutReady(() => {
      if (this.closed) return;
      this.ready = true;
      const { vault, metadataCache } = this.app;
      this.registerEvent(metadataCache.on('changed', (file, text, cache) => this.metadataChanged(file, text, cache)));
      this.registerEvent(metadataCache.on('resolved', () => {
        if (!this.indexComplete || this.touched.size) this.schedule();
      }));
      this.registerEvent(vault.on('modify', (file) => {
        if (!(file instanceof TFile) || file.extension !== 'md' || this.expectedWrites.has(file.path)) return;
        this.pending.add(file.path);
        this.revision++;
      }));
      this.registerEvent(vault.on('create', (file) => {
        if (file instanceof TFile && file.extension === 'md') this.structureChanged(file.path);
      }));
      this.registerEvent(vault.on('delete', (file) => {
        if (!(file instanceof TFile) || file.extension === 'md') {
          if (!this.data.paused) this.queueDeletedReferences(file.path);
          this.structureChanged(file.path, file.path);
        }
      }));
      this.registerEvent(vault.on('rename', (file, previous) => {
        if (!(file instanceof TFile) || file.extension === 'md' || previous.endsWith('.md')) {
          this.structureChanged(file.path, previous);
        }
      }));
      this.schedule();
    });
  }

  onunload(): void {
    this.closed = true;
    window.clearTimeout(this.timer);
    this.preview?.close();
  }

  private structureChanged(path: string, previous?: string): void {
    if (previous) {
      for (const known of new Set([...this.links.keys(), ...this.pending, ...this.expectedWrites.keys()])) {
        if (known !== previous && !known.startsWith(`${previous}/`)) continue;
        this.links.delete(known);
        this.pending.delete(known);
        this.expectedWrites.delete(known);
      }
      for (const source of this.deletedReferences.keys()) {
        if (source === previous || source.startsWith(`${previous}/`)) this.deletedReferences.delete(source);
      }
    }
    this.indexComplete = false;
    this.revision++;
    this.touched.add(path);
    this.schedule();
  }

  private queueDeletedReferences(path: string): void {
    for (const [target, sources] of this.referencesByTarget) {
      if (target !== path && !target.startsWith(`${path}/`)) continue;
      for (const [source, references] of sources) {
        let queued = this.deletedReferences.get(source);
        if (!queued) this.deletedReferences.set(source, queued = new Set());
        for (const reference of references) queued.add(reference);
      }
      this.referencesByTarget.delete(target);
    }
  }

  private metadataChanged(file: TFile, text: string, cache: CachedMetadata): void {
    if (file.extension !== 'md') return;
    const ownedWrite = this.expectedWrites.get(file.path) === text;
    const externalChange = this.pending.delete(file.path) || this.links.has(file.path);
    this.expectedWrites.delete(file.path);
    const note = parseNote(text, cache);
    if (note) {
      this.links.set(file.path, note.links);
    } else {
      this.links.delete(file.path);
      this.indexComplete = false;
    }
    if (!ownedWrite) {
      this.revision++;
      if (this.incoming || externalChange) this.touched.add(file.path);
      this.schedule();
    }
  }

  private schedule(): void {
    window.clearTimeout(this.timer);
    if (!this.ready || this.closed || this.busy || this.preview || this.pending.size) return;
    this.timer = window.setTimeout(() => void this.run(() => this.update(), true), 400);
  }

  private async run(task: () => Promise<void>, quiet = false): Promise<void> {
    if (this.closed) return;
    if (!this.ready || this.busy || this.preview || (this.pending.size && !quiet)) {
      if (!quiet) new Notice('互链正在等待 Obsidian 完成保存或扫描，请稍后重试。');
      return;
    }
    this.busy = true;
    const revision = this.revision;
    try {
      await task();
    } catch (error) {
      console.error('正文自动互链', error);
      new Notice('互链操作未完成，详情见开发者控制台。');
    } finally {
      this.busy = false;
      if (revision !== this.revision) this.schedule();
    }
  }

  private resolve(reference: string, source: string): string | undefined {
    const { path } = parseLinktext(reference);
    if (!path) return undefined;
    const file = this.app.metadataCache.getFirstLinkpathDest(path, source);
    return file?.extension === 'md' && file.path !== source ? file.path : undefined;
  }

  private format(origin: string, destination: string): string | undefined {
    const file = this.app.vault.getAbstractFileByPath(origin);
    if (!(file instanceof TFile)) return undefined;
    for (const path of [file.path.slice(0, -3), file.path, file.basename]) {
      if (!/[\[\]|#%\r\n]/.test(path) && this.resolve(path, destination) === origin) {
        return path === file.basename || /[\[\]|\r\n]/.test(file.basename)
          ? `[[${path}]]` : `[[${path}|${file.basename}]]`;
      }
    }
    // Respect filenames that cannot be expressed safely as a wikilink.
    const relative = this.app.metadataCache.fileToLinktext(file, destination, false);
    const link = this.app.fileManager.generateMarkdownLink(file, destination);
    return this.resolve(relative, destination) === origin && link.startsWith('[') && !link.startsWith('[[')
      ? link : undefined;
  }

  private async fillIndex(): Promise<boolean> {
    if (this.indexComplete) return true;
    const revision = this.revision;
    const { vault, metadataCache } = this.app;
    const files = vault.getMarkdownFiles().filter((file) => !this.links.has(file.path));
    for (let index = 0; index < files.length; index += READ_LIMIT) {
      if (this.closed || revision !== this.revision) return false;
      await Promise.all(files.slice(index, index + READ_LIMIT).map(async (file) => {
        const { path } = file;
        const text = await vault.cachedRead(file);
        if (this.links.has(path) || revision !== this.revision) return;
        const cache = metadataCache.getFileCache(file);
        const note = cache && parseNote(text, cache);
        if (note) this.links.set(path, note.links);
      }));
    }
    this.indexComplete = revision === this.revision && files.every((file) => this.links.has(file.path));
    return this.indexComplete;
  }

  private graph(): { incoming: LinkGraph; outgoing: LinkGraph } {
    const incoming: LinkGraph = new Map();
    const outgoing: LinkGraph = new Map();
    const referencesByTarget = new Map<string, Map<string, Set<string>>>();
    for (const [source, links] of this.links) {
      const targets = new Set<string>();
      for (const link of links) {
        const target = this.resolve(link.reference, source);
        if (!target) continue;
        let sources = referencesByTarget.get(target);
        if (!sources) referencesByTarget.set(target, sources = new Map());
        let references = sources.get(source);
        if (!references) sources.set(source, references = new Set());
        references.add(link.reference);
        if (link.wiki) targets.add(target);
      }
      outgoing.set(source, targets);
      for (const target of targets) {
        let origins = incoming.get(target);
        if (!origins) incoming.set(target, origins = new Set());
        origins.add(source);
      }
    }
    this.referencesByTarget = referencesByTarget;
    return { incoming, outgoing };
  }

  private async update(): Promise<void> {
    if (!(await this.fillIndex()) || this.closed || this.pending.size) return;
    const { incoming, outgoing } = this.graph();
    const targets = new Set([...this.touched, ...this.deletedReferences.keys()]);
    for (const path of this.touched) {
      for (const target of outgoing.get(path) ?? EMPTY) targets.add(target);
    }
    if (this.incoming) {
      for (const path of new Set([...this.incoming.keys(), ...incoming.keys()])) {
        if (!equivalent(this.incoming.get(path) ?? EMPTY, incoming.get(path) ?? EMPTY)) targets.add(path);
      }
    }
    if (this.data.paused || !targets.size) {
      this.incoming = incoming;
      this.touched.clear();
      return;
    }
    const revision = this.revision;
    const { plans, skipped } = await this.plan(targets, incoming, revision, this.deletedReferences);
    if (revision !== this.revision || this.closed) return;
    const applied = await this.writePlans(plans, '自动', revision);
    if (revision !== this.revision || this.closed) return;
    const retry = new Set([...skipped, ...plans.filter(({ path }) => !applied.has(path)).map(({ path }) => path)]);
    for (const path of this.deletedReferences.keys()) {
      if (!retry.has(path)) this.deletedReferences.delete(path);
    }
    this.incoming = incoming;
    this.touched.clear();
    if (skipped.length) new Notice(`自动互链跳过 ${skipped.length} 篇笔记，可在全库预览中查看。`);
  }

  private async plan(paths: Iterable<string>, graph: LinkGraph, revision: number,
    deletedReferences?: ReadonlyMap<string, ReadonlySet<string>>): Promise<{
    plans: FilePlan[];
    skipped: string[];
  }> {
    const { vault, metadataCache } = this.app;
    const plans: FilePlan[] = [];
    const skipped: string[] = [];
    const list = [...paths].sort();
    for (let index = 0; index < list.length; index += READ_LIMIT) {
      if (this.closed || revision !== this.revision) break;
      const rows = await Promise.all(list.slice(index, index + READ_LIMIT).map(async (path) => {
        const file = vault.getAbstractFileByPath(path);
        if (!(file instanceof TFile) || file.extension !== 'md') return;
        const before = await vault.cachedRead(file);
        const cache = metadataCache.getFileCache(file);
        const note = cache && parseNote(before, cache);
        const edits = note && planNote(note, graph.get(path) ?? EMPTY,
          (reference) => this.resolve(reference, path), (origin) => this.format(origin, path),
          deletedReferences?.get(path));
        if (!edits || (edits.edits.length && this.hasUnsavedEditor(path, before))) {
          skipped.push(path);
          return;
        }
        if (edits.edits.length) return { path, before, after: applyEdits(before, edits.edits), ...edits };
      }));
      for (const row of rows) if (row) plans.push(row);
    }
    return { plans, skipped: skipped.sort() };
  }

  private async withProgress(message: string, task: () => Promise<void>): Promise<void> {
    const progress = new Notice(message, 0);
    try {
      await task();
    } finally {
      progress.hide();
    }
  }

  private async previewVault(): Promise<void> {
    if (!(await this.fillIndex()) || this.pending.size) {
      new Notice('部分笔记还未完成索引，请稍后重新预览。');
      return;
    }
    if (this.closed) return;
    const revision = this.revision;
    const { incoming } = this.graph();
    const { plans, skipped } = await this.plan(this.links.keys(), incoming, revision);
    if (this.closed) return;
    if (revision !== this.revision) {
      new Notice('扫描期间笔记有变化，请重新预览。');
      return;
    }
    this.preview = new Preview(this.app, plans, skipped, (accepted) => {
      this.preview = undefined;
      if (accepted && !this.closed) {
        void this.run(async () => {
          if (revision !== this.revision) {
            new Notice('预览后笔记有变化，请重新预览。');
            return;
          }
          await this.withProgress(`正在批量写入 ${plans.length} 篇笔记…`, async () => {
            await this.writePlans(plans, '批量', revision);
          });
        }).finally(() => this.schedule());
      } else {
        this.schedule();
      }
    });
    this.preview.open();
  }

  private hasUnsavedEditor(path: string, text: string): boolean {
    return this.app.workspace.getLeavesOfType('markdown').some(({ view }) => view instanceof MarkdownView
      && view.file?.path === path && view.getMode() === 'source'
      && view.editor.getValue().replace(/\r\n/g, '\n') !== text.replace(/\r\n/g, '\n'));
  }

  private async write(path: string, before: string, after: string, revision?: number): Promise<boolean> {
    const { vault } = this.app;
    const file = vault.getAbstractFileByPath(path);
    if (!(file instanceof TFile)) return false;
    const conflict = new Error('笔记或预览已变化');
    try {
      await vault.process(file, (current) => {
        if (this.closed || file.path !== path || (revision !== undefined && revision !== this.revision)
          || current !== before || this.hasUnsavedEditor(path, current)) throw conflict;
        this.expectedWrites.set(path, after);
        return after;
      });
      return true;
    } catch (error) {
      this.expectedWrites.delete(path);
      if (error !== conflict) console.error('正文自动互链', path, error);
      return false;
    }
  }

  private async writePlans(plans: FilePlan[], kind: UndoGroup['kind'], revision: number): Promise<Set<string>> {
    if (!plans.length || this.closed) return new Set();
    const entries: UndoEntry[] = [];
    for (let index = 0; index < plans.length; index += READ_LIMIT) {
      const chunk = await Promise.all(plans.slice(index, index + READ_LIMIT).map(async ({ path, before, after, edits }) => {
        const [beforeHash, afterHash] = await Promise.all([digest(before), digest(after)]);
        return { path, beforeHash, afterHash, edits: invertEdits(edits) };
      }));
      entries.push(...chunk);
      if (this.closed || revision !== this.revision) {
        if (kind === '批量') new Notice('笔记内容有变化，请重新预览。');
        return new Set();
      }
    }

    const oldHistory = this.data.history;
    const group = { kind, entries };
    const history = [...oldHistory, group].slice(-HISTORY_LIMIT);
    // Save the undo data first so an interrupted batch can still be safely rolled back.
    await this.saveData({ ...this.data, history });
    this.data.history = history;
    const applied: UndoEntry[] = [];
    for (const [index, { path, before, after }] of plans.entries()) {
      if (this.closed || revision !== this.revision) break;
      if (await this.write(path, before, after, revision)) applied.push(entries[index]);
    }
    if (this.closed) return new Set();
    const finishedHistory = applied.length ? [...oldHistory, { kind, entries: applied }].slice(-HISTORY_LIMIT) : oldHistory;
    await this.saveData({ ...this.data, history: finishedHistory });
    this.data.history = finishedHistory;
    if (kind === '批量' || applied.length < plans.length) {
      new Notice(`互链写入 ${applied.length} 篇，跳过 ${plans.length - applied.length} 篇。`);
    }
    return new Set(applied.map(({ path }) => path));
  }

  private async setPaused(paused: boolean): Promise<void> {
    if (!paused) {
      if (!(await this.fillIndex()) || this.pending.size) {
        new Notice('部分笔记还未完成索引，请稍后恢复自动互链。');
        return;
      }
      this.incoming = this.graph().incoming;
      this.touched.clear();
    }
    await this.saveData({ ...this.data, paused });
    this.data.paused = paused;
    if (paused) this.deletedReferences.clear();
    new Notice(paused ? '已暂停自动互链。' : '已恢复自动互链。');
  }

  private async undo(): Promise<void> {
    const group = this.data.history[this.data.history.length - 1];
    if (!group) {
      new Notice('没有可撤销的互链写入。');
      return;
    }
    await this.saveData({ ...this.data, paused: true });
    this.data.paused = true;
    this.deletedReferences.clear();
    let restored = 0;
    let skipped = 0;
    const retry: UndoEntry[] = [];
    for (const entry of group.entries) {
      if (this.closed) return;
      const { path, beforeHash, afterHash, edits } = entry;
      const file = this.app.vault.getAbstractFileByPath(path);
      if (!(file instanceof TFile)) {
        skipped++;
        continue;
      }
      const current = await this.app.vault.read(file);
      const hash = await digest(current);
      if (hash !== beforeHash && hash !== afterHash) {
        skipped++;
        continue;
      }
      if (this.hasUnsavedEditor(path, current)) {
        retry.push(entry);
        continue;
      }
      if (hash === beforeHash) continue;
      if (await this.write(path, current, applyEdits(current, edits))) restored++;
      else retry.push(entry);
    }
    if (this.closed) return;
    const history = this.data.history.slice(0, -1);
    if (retry.length) history.push({ ...group, entries: retry });
    await this.saveData({ ...this.data, history });
    this.data.history = history;
    const retryMessage = retry.length ? `保留暂未撤销的 ${retry.length} 篇，可再次执行撤销命令。` : '';
    new Notice(`已撤销${group.kind}写入中的 ${restored} 篇，跳过有冲突的 ${skipped} 篇。${retryMessage}自动互链已暂停。`);
  }
}
