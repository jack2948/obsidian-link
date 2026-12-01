import { App, Modal, Setting } from 'obsidian';
import type { NotePlan } from './notes';

export interface PreviewRow extends NotePlan {
  path: string;
}

const PAGE_SIZE = 20;

export class Preview extends Modal {
  private page = 0;
  private accepted = false;

  constructor(
    app: App,
    private readonly rows: PreviewRow[],
    private readonly skipped: string[],
    private readonly finish: (accepted: boolean) => void,
  ) {
    super(app);
  }

  onOpen(): void {
    this.setTitle('全库互链预览');
    this.render();
  }

  onClose(): void {
    this.contentEl.empty();
    this.finish(this.accepted);
  }

  private render(): void {
    this.contentEl.empty();
    const added = this.rows.reduce((count, row) => count + row.added.length, 0);
    const removed = this.rows.reduce((count, row) => count + row.removed.length, 0);
    const updated = this.rows.reduce((count, row) => count + row.updated.length, 0);
    this.contentEl.createEl('p', {
      text: `将修改 ${this.rows.length} 篇笔记，新增 ${added} 条，移除 ${removed} 条，整理格式 ${updated} 处。`,
    });
    if (this.skipped.length) {
      const details = this.contentEl.createEl('details');
      details.createEl('summary', { text: `跳过 ${this.skipped.length} 篇暂时无法安全修改的笔记` });
      details.createEl('p', { text: '请检查这些笔记是否有未保存的编辑、未闭合的代码块或注释。' });
      const list = details.createEl('ul');
      for (const path of this.skipped) list.createEl('li', { text: path });
    }

    const pageCount = Math.max(1, Math.ceil(this.rows.length / PAGE_SIZE));
    const start = this.page * PAGE_SIZE;
    for (const row of this.rows.slice(start, start + PAGE_SIZE)) {
      const details = this.contentEl.createEl('details');
      details.createEl('summary', {
        text: `${row.path}（新增 ${row.added.length}，移除 ${row.removed.length}，格式整理 ${row.updated.length}）`,
      });
      const list = details.createEl('ul');
      for (const link of row.added) list.createEl('li', { text: `新增 ${link}` });
      for (const link of row.removed) list.createEl('li', { text: `移除 ${link}` });
      for (const item of row.updated) list.createEl('li', { text: `整理格式 ${item}` });
      if (!row.added.length && !row.removed.length && !row.updated.length) {
        list.createEl('li', { text: '清理插件创建的空章节' });
      }
    }
    if (pageCount > 1) {
      new Setting(this.contentEl)
        .setName(`第 ${this.page + 1} / ${pageCount} 页`)
        .addButton((button) => button.setButtonText('上一页').setDisabled(this.page === 0).onClick(() => {
          this.page--;
          this.render();
        }))
        .addButton((button) => button.setButtonText('下一页').setDisabled(this.page + 1 === pageCount).onClick(() => {
          this.page++;
          this.render();
        }));
    }
    new Setting(this.contentEl)
      .addButton((button) => button.setButtonText(this.rows.length ? '取消' : '关闭').onClick(() => this.close()))
      .addButton((button) => button.setButtonText('应用预览').setCta().setDisabled(!this.rows.length).onClick(() => {
        this.accepted = true;
        this.close();
      }));
  }
}
