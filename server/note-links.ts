import { localLibrary } from './library-scope.ts';
import { createHash } from 'node:crypto';
import { RequestError } from './library.ts';
import type { DatabaseSync } from 'node:sqlite';

// Notes can contain plain Zotero links and percent-encoded annotation provenance.
const itemURI = /(https?:\/\/zotero\.org\/users\/(local\/[a-z0-9]+|\d+)\/items\/|zotero:\/\/(?:open-pdf|select)\/library\/items\/|https?%3a%2f%2fzotero\.org%2fusers%2f(local%2f[a-z0-9]+|\d+)%2fitems%2f|zotero%3a%2f%2f(?:open-pdf|select)%2flibrary%2fitems%2f)([a-z0-9_-]+)/gi;

function accounts(note: string) {
  const keys: string[] = [];
  for (const [, , user, encoded, key] of note.matchAll(itemURI)) {
    if (user || encoded) keys.push((user || encoded.replace(/%2f/gi, '/')) + '/' + key);
  }
  return keys;
}

type Flag = boolean | null;
type Anchored = { bits: string; blocks: string[]; version?: number };
type Order = Record<string, string | Anchored>;

function linkBlocks(note: string, legacy = false) {
  const result = new Map<string, string[]>();
  const boundary = legacy || !/<[a-z][\w:-]*(?=[\s/>])/i.test(note)
    ? /(?=<\/?(?:p|div|li|h[1-6]|blockquote|pre|tr)\b|[\r\n])/i
    : /(?=<\/?(?:p|div|li|h[1-6]|blockquote|pre|tr)\b)/i;
  for (const block of note.split(boundary)) {
    const keys = accounts(block);
    if (!keys.length) continue;
    const digest = createHash('sha256').update(block).digest('hex');
    keys.forEach((key, i) => {
      if (!result.has(key)) result.set(key, []);
      result.get(key)!.push(digest + ':' + i);
    });
  }
  return result;
}

function alignBits(saved: Anchored, blocks: string[]) {
  if (blocks.length === saved.blocks.length && blocks.every((b,i) => b === saved.blocks[i])) return saved.bits;
  const evidence = new Map<string, { bit: string; count: number }>();
  saved.blocks.forEach((block, i) => {
    const entry = evidence.get(block) ?? { bit: saved.bits[i], count: 0 };
    if (entry.bit !== saved.bits[i]) entry.bit = '?';
    entry.count++;
    evidence.set(block, entry);
  });
  for (const block of blocks) {
    const entry = evidence.get(block);
    if (entry) entry.count--;
  }
  // Extra identical paragraphs cannot all claim the same original occurrence.
  const bits = blocks.map(block => {
    const entry = evidence.get(block);
    return entry && entry.count >= 0 ? entry.bit : '?';
  });
  if (blocks.length === saved.blocks.length) {
    const remaining = new Set([...new Set(saved.bits)].filter(bit =>
      saved.bits.split(bit).length - 1 > bits.filter(x => x === bit).length));
    if (remaining.size === 1) return bits.map(x => x === '?' ? [...remaining][0] : x).join('');
  }
  return bits.join('');
}

export class NoteLinks {
  private readonly db: DatabaseSync;
  constructor(db: DatabaseSync) { this.db = db; }

  private receipts(source: string) {
    if (!this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='zotero_import_values'").get()) return [];
    return this.db.prepare("SELECT field,value FROM zotero_import_values WHERE source=? AND field IN ('note-accounts','note-link-order')").all(source);
  }

  flags(source: string, note: string): Flag[] {
    const keys = accounts(note);
    if (!keys.length) return [];
    const receipts = this.receipts(source);
    const order: Order = JSON.parse(String(receipts.find(r => r.field === 'note-link-order')?.value || '{}'));
    const legacy = new Set(receipts.filter(r => r.field === 'note-accounts').map(r => r.value));
    const counts = new Map<string, number>(), seen = new Map<string, number>();
    for (const key of keys) counts.set(key, (counts.get(key) || 0) + 1);
    const blocks = new Map<boolean, ReturnType<typeof linkBlocks>>();
    const aligned = new Map<string, string>();
    return keys.map(key => {
      const index = seen.get(key) || 0;
      seen.set(key, index + 1);
      if (!aligned.has(key)) {
        const entry = order[key];
        if (typeof entry === 'object') {
          const legacyBlocks = entry.version !== 2;
          if (!blocks.has(legacyBlocks)) blocks.set(legacyBlocks, linkBlocks(note, legacyBlocks));
          aligned.set(key, alignBits(entry, blocks.get(legacyBlocks)!.get(key)!));
        } else aligned.set(key, entry || '');
      }
      const bits = aligned.get(key)!;
      if (bits.length !== counts.get(key)) return key.startsWith('1/') !== legacy.has(key);
      return bits[index] === '?' ? null : bits[index] === '1';
    });
  }

  save(source: string, note: string, flags: Flag[]) {
    const keys = accounts(note);
    const groups: Record<string, string> = {};
    keys.forEach((key, index) => { groups[key] = (groups[key] || '') + (flags[index] === null ? '?' : flags[index] ? '1' : '0'); });
    const receipts = this.receipts(source);
    const existing = receipts.find(r => r.field === 'note-link-order');
    const needed = keys.some((key, i) => key.startsWith('1/') !== flags[i]) || receipts.some(r => r.field === 'note-accounts');
    const order: Order = {};
    let blocks: ReturnType<typeof linkBlocks> | undefined;
    if (needed) for (const key of Object.keys(groups).sort()) {
      const bits = groups[key];
      if (new Set(bits).size > 1 || bits.includes('?')) {
        blocks ??= linkBlocks(note);
        order[key] = { bits, blocks: blocks.get(key)!, version: 2 };
      } else order[key] = bits;
    }
    const value = JSON.stringify(order);
    if (String(existing?.value || '{}') === value) return;
    if (existing) this.db.prepare("DELETE FROM zotero_import_values WHERE source=? AND field='note-link-order'").run(source);
    if (value !== '{}') this.db.prepare("INSERT INTO zotero_import_values VALUES(?,'note-link-order',?)").run(source, value);
  }

  prepareEdit(source: string, before: unknown, after: unknown) {
    if (typeof before !== 'string' || before === after || typeof after !== 'string') return;
    // Upgrade older positional receipts while the pre-edit order is still known.
    const receipts = this.receipts(source);
    if (!receipts.length) return;
    const receipt = receipts.find(r => r.field === 'note-link-order');
    if (!receipt || Object.values(JSON.parse(String(receipt.value)) as Order).some(v =>
      typeof v === 'string' ? v.includes('0') && v.includes('1') : v.version !== 2)) {
      this.save(source, before, this.flags(source, before));
    }
    const flags = this.flags(source, after);
    // Carry forward each determinate edit. An ambiguous edit keeps the last known evidence.
    if (!flags.includes(null)) this.save(source, after, flags);
  }

  redirect(data: Record<string, any>, redirects: Map<string, string>, source: string) {
    if (typeof data.note !== 'string') return false;
    const scope = localLibrary(this.db);
    if (scope.type === 'group') {
      const original: string = data.note;
      const links = /(\b(?:https?:\/\/(?:www\.)?zotero\.org|zotero:\/\/(?:select|open-pdf))\/groups\/(\d+)\/items\/|\b(?:https?%3a%2f%2f(?:www\.)?zotero\.org|zotero%3a%2f%2f(?:select|open-pdf))%2fgroups%2f(\d+)%2fitems%2f)([A-Za-z0-9_-]+)/gi;
      data.note = original.replace(links, (whole, prefix, plain, encoded, item) =>
        Number(plain ?? encoded) === scope.id && redirects.has(item) ? prefix + redirects.get(item) : whole);
      return data.note !== original;
    }
    const original = data.note, flags = this.flags(source, original);
    let index = 0;
    data.note = original.replace(itemURI, (uri: string, prefix: string, user: string, encoded: string, key: string) => {
      const local = user || encoded ? flags[index++] : true;
      const target = redirects.get(key);
      if (target && local === null) throw new RequestError(409, 'Cannot identify the edited citation to ' + key + '.');
      if (!local || !target) return uri;
      prefix = prefix.replace(/(\/users\/|%2fusers%2f).+(\/items\/|%2fitems%2f)$/i,
        (_match: string, users: string, items: string) => users + '1' + items);
      return prefix + target;
    });
    if (original === data.note) return false;
    this.save(source, data.note, flags);
    return true;
  }
}
