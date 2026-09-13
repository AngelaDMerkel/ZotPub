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

export class NoteLinks {
  private readonly db: DatabaseSync;
  constructor(db: DatabaseSync) { this.db = db; }

  private receipts(source: string) {
    if (!this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='zotero_import_values'").get()) return [];
    return this.db.prepare("SELECT field,value FROM zotero_import_values WHERE source=? AND field IN ('note-accounts','note-link-order')").all(source);
  }

  flags(source: string, note: string): boolean[] {
    const keys = accounts(note);
    if (!keys.length) return [];
    const receipts = this.receipts(source);
    const order = JSON.parse(String(receipts.find(r => r.field === 'note-link-order')?.value || '{}'));
    const legacy = new Set(receipts.filter(r => r.field === 'note-accounts').map(r => r.value));
    const counts = new Map<string, number>(), seen = new Map<string, number>();
    for (const key of keys) counts.set(key, (counts.get(key) || 0) + 1);
    return keys.map(key => {
      const index = seen.get(key) || 0;
      seen.set(key, index + 1);
      return order[key]?.length === counts.get(key) ? order[key][index] === '1' : key.startsWith('1/') !== legacy.has(key);
    });
  }

  save(source: string, note: string, flags: boolean[]) {
    const keys = accounts(note);
    const groups: Record<string, string> = {};
    keys.forEach((key, index) => { groups[key] = (groups[key] || '') + (flags[index] ? '1' : '0'); });
    const receipts = this.receipts(source);
    const existing = receipts.find(r => r.field === 'note-link-order');
    const needed = keys.some((key, i) => key.startsWith('1/') !== flags[i]) || receipts.some(r => r.field === 'note-accounts');
    const value = JSON.stringify(needed ? groups : {}, Object.keys(groups).sort());
    if (String(existing?.value || '{}') === value) return;
    if (existing) this.db.prepare("DELETE FROM zotero_import_values WHERE source=? AND field='note-link-order'").run(source);
    if (value !== '{}') this.db.prepare("INSERT INTO zotero_import_values VALUES(?,'note-link-order',?)").run(source, value);
  }

  redirect(data: Record<string, any>, redirects: Map<string, string>, source: string) {
    if (typeof data.note !== 'string') return false;
    const original = data.note, flags = this.flags(source, original);
    let index = 0;
    data.note = original.replace(itemURI, (uri: string, prefix: string, user: string, encoded: string, key: string) => {
      const local = user || encoded ? flags[index++] : true;
      const target = redirects.get(key);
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
