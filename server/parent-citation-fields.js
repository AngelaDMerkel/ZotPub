// The review and the writer use the same options when the user changes item type.
export function parentFieldOptions(sources, itemType, schema) {
  const target = schema.itemTypes[itemType];
  const options = {};
  for (const source of sources) {
    const original = schema.itemTypes[source.itemType];
    for (const [field, value] of Object.entries(source.fields)) {
      if (!value || (Array.isArray(value) && !value.length)) continue;
      const base = original.baseFields?.[field] || field;
      const destination = field === 'creators' ? field : (field === 'title' || field === original.titleField)
        ? target.titleField || 'title' : target.fields.includes(field) ? field :
          target.fields.find(name => (target.baseFields?.[name] || name) === base);
      if (!destination) continue;
      const mapped = field === 'creators' ? value.map(person => target.creators.includes(person.creatorType) ? person :
        {...person, creatorType:person.creatorType === original.creators[0] || !target.creators.includes('contributor') ? target.creators[0] : 'contributor'}) : value;
      const choices = options[destination] ||= [];
      if (!choices.some(choice => JSON.stringify(choice.value) === JSON.stringify(mapped))) {
        choices.push({value:mapped, source:source.label, key:source.key});
      }
    }
  }
  return options;
}
