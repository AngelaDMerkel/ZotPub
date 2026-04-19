import { request } from './transport.js';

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
    'Preserved',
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
  const missingByKey = new Set((report.missing || []).map((file) => file.key));
  for (const record of report.records || []) {
    if (record.status === 'missing' && missingByKey.has(record.key)) continue;
    rows.push([
      record.kind,
      record.key,
      record.parent,
      record.name,
      record.status,
      '',
      '',
      '',
      record.sourceSHA256,
      record.destinationSHA256,
      record.reason,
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
      [file.kind, file.item || file.parentTitle].filter(Boolean).join(' — '),
    ]);
  }
  return rows.map((row) => row.map(cell).join(',')).join('\r\n') + '\r\n';
}

export async function downloadReport(url, signal) {
  const report = await request(url, 'GET', signal);
  const blob = new Blob([reportCSV(report)], { type: 'text/csv;charset=utf-8' });
  const link = document.createElement('a');
  const objectURL = URL.createObjectURL(blob);
  link.href = objectURL;
  link.download = 'zotero-import-report.csv';
  link.click();
  setTimeout(() => URL.revokeObjectURL(objectURL), 1000);
}
