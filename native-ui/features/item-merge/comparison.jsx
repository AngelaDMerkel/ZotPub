export function displayValue(value) {
  if (!Array.isArray(value)) return String(value);
  return value.map(person => {
    const name = person.name || [person.firstName, person.lastName].filter(Boolean).join(' ');
    return person.creatorType ? name + ' (' + person.creatorType + ')' : name;
  }).join(', ');
}

export function hasValue(value, field) {
  if (field === 'creators') return Array.isArray(value) && value.some(person =>
    [person?.name, person?.firstName, person?.lastName].some(name => typeof name === 'string' && name.trim()));
  return typeof value === 'string' ? !!value.trim() : value != null;
}

export default function Comparison({ records, recordLabel, rows, titleField, keep, changeKeeper, choices, choose, saving }) {
  return (
    <div className="merge-table-scroll" role="region" aria-label="Source record comparison" tabIndex={0}>
      <table className="merge-table" style={{ '--merge-columns': records.length }}>
        <caption className="offscreen">Compare source records and select the values to keep</caption>
        <colgroup><col className="merge-field-column" />{records.map(r => <col key={r.key} />)}</colgroup>
        <thead><tr>
          <th scope="col">Record to keep</th>
          {records.map(record => <th key={record.key} scope="col">
            <label>
              <input type="radio" name="merge-keeper" value={record.key} checked={keep === record.key} disabled={saving}
                aria-label={'Keep ' + (record[titleField] || record.title || 'Untitled') + ' (' + record.key + ')'}
                onChange={() => changeKeeper(record.key)} />
              <span>{record[titleField] || record.title || 'Untitled'}<small>{recordLabel(record)}</small></span>
            </label>
          </th>)}
        </tr></thead>
        <tbody>{rows.map(({ field, localized, options }) => {
          const conflict = options.length > 1;
          const selected = choices[field] || options[0].key;
          return <tr key={field}>
            <th scope="row">{localized}</th>
            {records.map(record => {
              const value = record[field];
              const text = hasValue(value, field) ? displayValue(value) : '';
              return <td key={record.key}>
                {!hasValue(value, field) ? <span className="merge-empty" aria-label="Empty">—</span> :
                  conflict ? <label><input type="radio" name={'merge-' + field} checked={record.key === selected}
                    disabled={saving} onChange={() => choose(field, record.key)}
                    aria-label={localized + ': ' + text + ' (' + record.key + ')'} /><span>{text}</span></label> : text}
              </td>;
            })}
          </tr>;
        })}</tbody>
      </table>
      {!rows.length && <p>All fields match.</p>}
    </div>
  );
}
