// The review and the writer use the same options when the user changes item type.
export function parentFieldOptions(sources, itemType, schema, work) {
  const target = schema.itemTypes[itemType];
  if (!work) {
    if (new Set(sources.map(s=>s.work)).size > 1) return {};
    work = sources[0]?.work;
  }
  const options = {};
  const inWork = sources.filter(s=>s.work === work);
  for (const source of [...inWork, ...sources.filter(s=>s.work !== work)]) {
    const other = source.work !== work;
    const original = schema.itemTypes[source.itemType];
    for (const [field, value] of Object.entries(source.fields)) {
      if (!value || (Array.isArray(value) && !value.length)) continue;
      const base = original.baseFields?.[field] || field;
      const destination = field === 'creators' ? field : (field === 'title' || field === original.titleField)
        ? target.titleField || 'title' : target.fields.includes(field) ? field :
          target.fields.find(name => (target.baseFields?.[name] || name) === base);
      if (!destination || other && [target.titleField || 'title','DOI','ISBN','PMID','PMCID','url','citationKey'].includes(destination)) continue;
      const mapped = field === 'creators' ? value.map(person => target.creators.includes(person.creatorType) ? person :
        {...person, creatorType:person.creatorType === original.creators[0] || !target.creators.includes('contributor') ? target.creators[0] : 'contributor'}) : value;
      const choices = options[destination] ||= [];
      if (other && !choices.length) choices.push({value:null,source:'Keep empty',key:''});
      const attribution = {label:source.label,key:source.key,origin:source.origin,work:source.work};
      const matching = choices.find(choice => JSON.stringify(choice.value) === JSON.stringify(mapped));
      if (!matching) {
        choices.push({value:mapped,source:source.label,key:source.key,origin:source.origin,work:source.work,evidence:[attribution]});
      } else if (!matching.evidence.some(entry=>entry.key === attribution.key && entry.label === attribution.label && entry.origin === attribution.origin)) {
        matching.evidence.push(attribution);
      }
    }
  }
  return options;
}
