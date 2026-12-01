import type { CachedMetadata } from 'obsidian';

const HEADING = '## 关联笔记';
const HEADING_MARKER = '<!-- managed-reciprocal-links:heading-v1 -->';
const LINK_MARKER = '<!-- managed-reciprocal-links:link-v1 -->';
const LEGACY_HEADING_MARKER = '%% managed-reciprocal-links:heading-v1 %%';
const LEGACY_LINK_MARKER = '%% managed-reciprocal-links:link-v1 %%';

export interface NoteLink {
  reference: string;
  wiki: boolean;
  start: number;
  original: string;
  label: string;
}

interface OwnedLink {
  line: number;
  reference: string;
  original: string;
  legacy: boolean;
}

interface ManagedSection {
  heading: number;
  end: number;
  marker?: number;
  legacy: boolean;
}

interface Line {
  start: number;
  text: string;
}

export interface Note {
  text: string;
  lines: Line[];
  links: NoteLink[];
  owned: OwnedLink[];
  heading: number | undefined;
  managedSections: ManagedSection[];
  frontmatterEnd: number;
}

export interface Edit {
  start: number;
  remove: string;
  insert: string;
}

export interface NotePlan {
  edits: Edit[];
  added: string[];
  removed: string[];
  updated: string[];
}

export function parseNote(text: string, cache: CachedMetadata): Note | null {
  let offset = 0;
  const lines = text.split('\n').map((raw) => {
    const line = { start: offset, text: raw.replace(/\r$/, '') };
    offset += raw.length + 1;
    return line;
  });
  const links: NoteLink[] = [];
  const owned: OwnedLink[] = [];
  for (const { link, original, displayText, position } of cache.links ?? []) {
    const { start, end } = position;
    const line = lines[start.line];
    const last = lines[end.line];
    if (!line || !last || text.slice(line.start + start.col, last.start + end.col)
      .replace(/\r\n/g, '\n') !== original.replace(/\r\n/g, '\n')) {
      return null;
    }
    if (start.col === 2 && start.line === end.line) {
      const current = line.text;
      const modern = current === `- ${original} ${LINK_MARKER}`;
      const legacy = current === `- ${original} ${LEGACY_LINK_MARKER}`;
      if (modern || legacy) {
        owned.push({ line: start.line, reference: link, original, legacy });
        continue;
      }
    }
    links.push({ reference: link, wiki: original.startsWith('[['),
      start: line.start + start.col, original: text.slice(line.start + start.col, last.start + end.col),
      label: displayText ?? link });
  }

  const headings = cache.headings ?? [];
  const managedSections: Note['managedSections'] = [];
  let heading: number | undefined;
  let sectionEnd = lines.length;
  for (let index = headings.length - 1; index >= 0; index--) {
    const item = headings[index];
    if (item.level > 2) continue;
    const line = item.position.start.line;
    const title = lines[line]?.text ?? '';
    const plainHeading = /^ {0,3}##[ \t]+关联笔记(?:[ \t]+#+)?[ \t]*$/.test(title);
    const markedHeading = /^ {0,3}##[ \t]+关联笔记[ \t]+<!-- managed-reciprocal-links:heading-v1 -->[ \t]*$/.test(title);
    const legacyMarker = title === HEADING && !lines[line + 1]?.text.trim()
      && lines[line + 2]?.text === LEGACY_HEADING_MARKER;
    if (item.level === 2 && (plainHeading || markedHeading)) {
      if (index === headings.length - 1) heading = line;
      if (markedHeading) managedSections.push({ heading: line, end: sectionEnd, legacy: false });
      if (legacyMarker) managedSections.push({ heading: line, end: sectionEnd, marker: line + 2, legacy: true });
    }
    sectionEnd = line;
  }
  return { text, lines, links, owned, heading, managedSections, frontmatterEnd: cache.frontmatterPosition?.end.line ?? -1 };
}

function canAppend(note: Note): boolean {
  let fence: string | undefined;
  let comment: string | undefined;
  for (let index = note.frontmatterEnd + 1; index < note.lines.length; index++) {
    const { text } = note.lines[index];
    const marks = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(text);
    if (fence) {
      if (marks?.[1].startsWith(fence) && !marks[2].trim()) fence = undefined;
      continue;
    }
    if (!comment && marks && (marks[1][0] === '~' || !marks[2].includes('`'))) {
      fence = marks[1];
      continue;
    }
    // A footer appended inside an unfinished fence or comment would never be indexed.
    const prose = comment ? text : text.replace(/(`+).*?\1/g, '');
    for (const match of prose.matchAll(/<!--|-->|%%|<\/?(?:pre|script|style|textarea)\b[^>]*>/gi)) {
      const token = match[0].toLowerCase();
      if (comment) {
        if (token === comment) comment = undefined;
      } else if (token === '<!--') {
        comment = '-->';
      } else if (token === '%%') {
        comment = '%%';
      } else if (/^<[a-z]/.test(token)) {
        comment = `</${/^<([a-z]+)/.exec(token)?.[1]}>`;
      }
    }
  }
  return !fence && !comment;
}

export function applyEdits(text: string, edits: readonly Edit[]): string {
  let offset = 0;
  const parts: string[] = [];
  for (const { start, remove, insert } of edits) {
    if (start < offset || text.slice(start, start + remove.length) !== remove) {
      throw new Error('笔记内容已变化');
    }
    parts.push(text.slice(offset, start), insert);
    offset = start + remove.length;
  }
  parts.push(text.slice(offset));
  return parts.join('');
}

export function invertEdits(edits: readonly Edit[]): Edit[] {
  let shift = 0;
  return edits.map(({ start, remove, insert }) => {
    const inverse = { start: start + shift, remove: insert, insert: remove };
    shift += insert.length - remove.length;
    return inverse;
  });
}

export function planNote(
  note: Note,
  incoming: ReadonlySet<string>,
  resolve: (reference: string) => string | undefined,
  format: (path: string) => string | undefined,
  deletedReferences: ReadonlySet<string> = new Set(),
): NotePlan | null {
  const wanted = new Set(incoming);
  for (const link of note.links) {
    const path = resolve(link.reference);
    if (path) wanted.delete(path);
  }

  const removed: string[] = [];
  const updated: string[] = [];
  const edits: Edit[] = [];
  for (const link of note.links) {
    if (!deletedReferences.has(link.reference) || resolve(link.reference)) continue;
    const label = link.label.replace(/[!-/:-@\[-`{-~]/g, '\\$&').replace(/\r?\n/g, ' ');
    edits.push({ start: link.start, remove: link.original, insert: label });
    removed.push(link.original);
  }
  const eol = note.text.includes('\r\n') ? '\r\n' : '\n';
  const removedLines = new Set<number>();
  for (const link of note.owned) {
    const path = resolve(link.reference);
    if (path && note.heading !== undefined && link.line > note.heading && wanted.delete(path)) {
      if (link.legacy) {
        const start = note.lines[link.line].start;
        const end = note.lines[link.line + 1]?.start ?? note.text.length;
        const line = note.text.slice(start, end);
        edits.push({ start, remove: line, insert: `- ${link.original} ${LINK_MARKER}${line.endsWith('\n') ? eol : ''}` });
        updated.push(link.original);
      }
      continue;
    }
    removed.push(link.original);
    removedLines.add(link.line);
  }
  const added: string[] = [];
  for (const path of [...wanted].sort()) {
    const link = format(path);
    if (!link) return null;
    added.push(link);
  }
  const { heading, lines, text } = note;
  const removedSections = new Set<number>();
  for (const section of note.managedSections) {
    if (section.heading === heading && added.length) continue;
    const bodyStart = section.marker === undefined ? section.heading + 1 : section.marker + 1;
    const empty = lines.slice(bodyStart, section.end)
      .every((line, index) => !line.text.trim() || removedLines.has(bodyStart + index));
    if (!empty) continue;
    removedSections.add(section.heading);
    for (let index = section.heading; index < section.end; index++) removedLines.add(index);
  }
  for (const section of note.managedSections) {
    if (!section.legacy || removedSections.has(section.heading)) continue;
    const header = note.lines[section.heading];
    const headerEnd = note.lines[section.heading + 1]?.start ?? text.length;
    const headerText = text.slice(header.start, headerEnd);
    edits.push({ start: header.start, remove: headerText, insert: `${HEADING} ${HEADING_MARKER}${headerText.endsWith('\n') ? eol : ''}` });
    if (section.marker !== undefined && !removedLines.has(section.marker)) {
      const markerStart = lines[section.marker].start;
      const markerEnd = lines[section.marker + 1]?.start ?? text.length;
      edits.push({ start: markerStart, remove: text.slice(markerStart, markerEnd), insert: '' });
    }
    updated.push('关联笔记章节');
  }
  for (const index of [...removedLines].sort((a, b) => a - b)) {
    const start = lines[index].start;
    const end = lines[index + 1]?.start ?? text.length;
    if (end > start) edits.push({ start, remove: text.slice(start, end), insert: '' });
  }
  edits.sort((first, second) => first.start - second.start);
  if (added.length > 0) {
    if (!canAppend(note)) return null;
    const remaining = applyEdits(text, edits);
    const atEnd = remaining.replace(/\r\n/g, '\n');
    const separator = !atEnd || atEnd.endsWith('\n\n') ? '' : atEnd.endsWith('\n') ? eol : eol + eol;
    const header = heading === undefined ? `${HEADING} ${HEADING_MARKER}${eol}${eol}` : '';
    const rows = added.map((link) => `- ${link} ${LINK_MARKER}`).join(eol);
    edits.push({ start: text.length, remove: '', insert: separator + header + rows + eol });
  }
  return { edits, added, removed, updated };
}
