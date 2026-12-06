export function importResultSummary({ checks, missing = [], preserved = {}, skipped, duplicateResults = {},
  skippedCollections = 0, skippedLibraries = 0 }) {
  let stored = 0, linked = 0, ambiguous = 0;
  for (const file of missing) {
    if (file.kind === 'linked') linked++;
    else if (file.sharedStorage) ambiguous++;
    else if (file.kind === 'webdav') stored++;
  }
  const total = checks.missing;
  const missingLabel = total.toLocaleString() + (total === 1 ? ' missing file' : ' missing files');
  const rows = [
    ['Stored files missing from folder', stored],
    ['Linked files unavailable', linked],
    ['Stored files shared by multiple libraries', ambiguous],
    ['Other unavailable files', total - stored - linked - ambiguous],
    ['Collections skipped', skippedCollections],
    ['Libraries skipped', skippedLibraries],
    ['Notes skipped', skipped?.notes],
    ['Files skipped', skipped?.files],
    ['Annotations skipped', skipped?.annotations],
    ...['notes', 'files', 'annotations'].map(kind => [
      kind[0].toUpperCase() + kind.slice(1) + (skipped ? ' preserved on NAS' : ' skipped or preserved'),
      preserved[kind],
    ]),
    ['Duplicate references skipped', duplicateResults.skipped],
    ['Duplicate references updated', duplicateResults.filled],
  ].filter(([, count]) => count > 0);
  return {
    title: total ? 'Imported with ' + missingLabel : 'Import complete',
    shortTitle: total ? missingLabel : 'Import complete',
    rows: rows.map(([label, count]) => [label, count.toLocaleString()]),
  };
}

function cell(value) {
  let text = value == null ? '' : String(value);
  // Neutralize spreadsheet formula interpretation, including leading whitespace.
  if (/^[\s\uFEFF]*[=+@-]/u.test(text) || /^[\t\r\n]/.test(text)) text = "'" + text;
  return '"' + text.replace(/"/g, '""') + '"';
}

export function reportCSV(report) {
  const rows = [[
    'Kind',
    'Key',
    'Parent',
    'Name',
    'Status',
    'Found',
    'Verified',
    report.skipped ? 'Preserved' : 'Skipped or preserved',
    'Source SHA-256',
    'Destination SHA-256',
    'Detail',
  ]];
  const counts = report.counts || report.inventory || {};
  const checks = report.verified || report.checks || {};
  const preserved = report.preserved || {};
  for (const kind of ['collections', 'references', 'notes', 'documents', 'embeddedImages', 'annotations']) {
    const found = kind === 'embeddedImages' ? counts.embeddedImages ?? counts.images : counts[kind];
    rows.push([kind, '', '', '', 'summary', found, checks[kind], preserved[kind], '', '', '']);
  }
  rows.push([
    'files',
    '',
    '',
    '',
    'summary',
    (counts.documents || 0) + (counts.embeddedImages || counts.images || 0),
    checks.files,
    preserved.files,
    '',
    '',
    '',
  ]);
  // Missing attachments have their own rows below, including their source reference.
  const missingByKey = new Set((report.missing || []).map((file) => JSON.stringify([file.groupID,file.key])));
  for (const record of report.records || []) {
    if (record.status === 'missing' && missingByKey.has(JSON.stringify([record.groupID,record.key]))) continue;
    rows.push([
      record.kind,
      record.key,
      record.parent,
      record.name,
      record.status === 'preserved' && !report.skipped ? 'skipped or preserved' : record.status,
      '',
      '',
      '',
      record.sourceSHA256,
      record.destinationSHA256,
      [record.libraryName,record.reason].filter(Boolean).join(' — '),
    ]);
  }
  for (const file of report.missing || []) {
    rows.push([
      'file',
      file.key,
      file.parent || file.parentTitle,
      file.name,
      'missing',
      '',
      '',
      '',
      '',
      '',
      [file.libraryName, file.kind, file.sharedStorage && 'Storage key shared by multiple libraries', file.item || file.parentTitle].filter(Boolean).join(' — '),
    ]);
  }
  return rows.map((row) => row.map(cell).join(',')).join('\r\n') + '\r\n';
}
