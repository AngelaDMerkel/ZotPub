// Project citation fields for both the comparison dialog and the merge writer.
// Keep the original records intact: the retired records retain their own schemas.
export function mergeFieldRecords(records, targetType, schema) {
  const target = schema.itemTypes[targetType];
  const byBase = new Map(target.fields.map(field => [target.baseFields?.[field] || field, field]));
  const extraLines = new Set();
  const projected = records.map(record => {
    const source = schema.itemTypes[record.itemType];
    const nativeTitle = source.titleField || 'title';
    const title = typeof record[nativeTitle] === 'string' && record[nativeTitle].trim() ? record[nativeTitle] : record.title;
    if (record.itemType === targetType) return { ...record, [nativeTitle]: title };

    const values = { key: record.key, itemType: record.itemType, [target.titleField || 'title']: title };
    for (const field of source.fields) {
      const raw = record[field];
      if (field === nativeTitle || raw == null || typeof raw === 'object') continue;
      // Older captures can store numeric citation fields such as volume or pages.
      const value = String(raw);
      if (!value.trim()) continue;
      const destination = target.fields.includes(field) ? field : byBase.get(source.baseFields?.[field] || field);
      if (destination) values[destination] = value;
      else extraLines.add((schema.labels.fields[field] || field) + ': ' + value);
    }
    values.creators = (Array.isArray(record.creators) ? record.creators : []).filter(Boolean).map(person => {
      const role = person.creatorType;
      if (target.creators.includes(role)) return person;
      const name = person.name || [person.firstName, person.lastName].filter(Boolean).join(' ');
      if (name) extraLines.add((schema.labels.creatorTypes[role] || role) + ': ' + name);
      const replacement = role === source.creators[0] ? target.creators[0] : 'contributor';
      return { ...person, creatorType: target.creators.includes(replacement) ? replacement : target.creators[0] };
    });
    return values;
  });

  if (extraLines.size) {
    // Preserve unmappable values with whichever existing Extra text the user selects.
    const options = projected.filter(record => String(record.extra ?? '').trim());
    for (const record of options.length ? options : [projected[0]]) {
      const existing = new Set(String(record.extra ?? '').split('\n'));
      const additions = [...extraLines].filter(line => !existing.has(line));
      record.extra = [String(record.extra ?? ''), ...additions].filter(Boolean).join('\n');
    }
  }
  return projected;
}
