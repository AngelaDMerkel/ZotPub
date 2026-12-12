import { isDeepStrictEqual } from 'node:util';
import { localLibrary, type LocalLibrary } from './library-scope.ts';
import { createHash } from 'node:crypto';
import { RequestError } from './catalog-storage.ts';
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

// Keep bare keys inside encoded annotation provenance in the same library as
// their attachment URI. Both key translation and merge redirects use this path.
export function mapNoteMarkup(note: string, translate: (text: string, onOwner?: (own: boolean) => void) => string,
  mapKey: (key: string) => string, groupID?: number): string {
  const remap = (value: any): any => {
    if (typeof value === 'string') return translate(value);
    if (Array.isArray(value)) return value.map(remap);
    if (!value || typeof value !== 'object') return value;
    const mapped: Record<string, any> = { ...value };
    let own = !Object.hasOwn(value, 'attachmentURI');
    for (const [field, v] of Object.entries(value)) {
      if (field === 'attachmentURI' && typeof v === 'string') {
        mapped[field] = translate(v, (local) => {
          own = local;
        });
      } else mapped[field] = remap(v);
    }
    if (own) {
      for (const field of ['attachmentKey', 'annotationKey']) {
        if (typeof mapped[field] === 'string') mapped[field] = mapKey(mapped[field]);
      }
    }
    return mapped;
  };
  let result = '', end = 0;
  for (const match of note.matchAll(/(data-(?:annotation|citation|citation-items)=)(["'])(.*?)\2/gi)) {
    result += translate(note.slice(end, match.index));
    end = match.index + match[0].length;
    let value;
    try {
      value = JSON.parse(decodeURIComponent(match[3]));
    } catch {
      result += translate(match[0]);
      continue;
    }
    const mapped = remap(value);
    result += isDeepStrictEqual(value, mapped)
      ? match[0]
      : match[1] + match[2] + encodeURIComponent(JSON.stringify(mapped)).replaceAll("'", '%27') +
        match[2];
  }
  return (result + translate(note.slice(end)))
    .replace(
      /(zotero:\/\/open-pdf\/library\/items\/[\w-]+\?[^"'<>\s]*?\bannotation=)([\w-]+)/gi,
      (whole: string, a: string, k: string) => groupID ? whole : a + mapKey(k),
    ).replace(
      /(zotero:\/\/open-pdf\/groups\/(\d+)\/items\/[\w-]+\?[^"'< >\s]*?\bannotation=)([\w-]+)/gi,
      (whole: string, prefix: string, group: string, id: string) =>
        Number(group) === groupID ? prefix + mapKey(id) : whole,
    ).replace(
      /(data-attachment-key=["'])([\w-]+)(["'])/gi,
      (_m: string, a: string, k: string, b: string) => a + mapKey(k) + b,
    );
}

type LinkScope = Pick<LocalLibrary, 'id' | 'type'>;
export function redirectNote(note: string, lookup: (key: string) => string | undefined, scope: LinkScope,
  flags?: Flag[], source?: string) {
  let index = 0;
  return mapNoteMarkup(note, (text, onOwner) => {
    if (scope.type === 'group') {
      const links = /(\b(?:https?:\/\/(?:www\.)?zotero\.org|zotero:\/\/(?:select|open-pdf))\/groups\/(\d+)\/items\/|\b(?:https?%3a%2f%2f(?:www\.)?zotero\.org|zotero%3a%2f%2f(?:select|open-pdf))%2fgroups%2f(\d+)%2fitems%2f)([A-Za-z0-9_-]+)/gi;
      return text.replace(links, (whole, prefix, plain, encoded, key) => {
        const own = Number(plain ?? encoded) === scope.id;
        onOwner?.(own);
        return own ? prefix + (lookup(key) ?? key) : whole;
      });
    }
    return text.replace(itemURI, (whole, prefix, user, encoded, key) => {
      const owner = user || encoded?.replace(/%2f/gi, '/');
      const own = owner ? (flags ? flags[index++] : owner === String(scope.id)) : true;
      onOwner?.(!!own);
      if (own === false) return whole;
      const target = lookup(key);
      if (target && own === null) throw new RequestError(409, 'Cannot identify the edited citation to ' + key + '.');
      if (!own || !target) return whole;
      if (owner) prefix = prefix.replace(/(\/users\/|%2fusers%2f).+(\/items\/|%2fitems%2f)$/i,
        (_match: string, users: string, items: string) => users + scope.id + items);
      return prefix + target;
    });
  }, key => lookup(key) ?? key, scope.type === 'group' ? scope.id : undefined);
}

// Only dc:relation is redirected. dc:replaces records historical identities.
export function redirectRelated(data: Record<string, any>, owner: string, prefix: string,
  lookup: (key: string) => string | undefined, survivor: boolean) {
  const related = data.relations?.['dc:relation'];
  if (!related) return false;
  const urls = Array.isArray(related) ? related : [related];
  let changed = false;
  const next = new Set<string>();
  for (const uri of urls) {
    const canonical = typeof uri === 'string' ? uri.replace(/^https:/, 'http:') : '';
    const key = canonical.startsWith(prefix) ? canonical.slice(prefix.length) : '';
    const target = key && lookup(key);
    if (target || survivor && key === owner) changed = true;
    if (target !== owner && !(survivor && key === owner)) next.add(target ? prefix + target : uri);
  }
  if (!changed) return false;
  data.relations = { ...data.relations };
  if (next.size) data.relations['dc:relation'] = next.size === 1 ? [...next][0] : [...next];
  else delete data.relations['dc:relation'];
  return true;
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
    const original = data.note, scope = localLibrary(this.db);
    const flags = scope.type === 'user' ? this.flags(source, original) : undefined;
    data.note = redirectNote(original, key => redirects.get(key), scope, flags, source);
    if (original === data.note) return false;
    if (flags) this.save(source, data.note, flags);
    return true;
  }
}
