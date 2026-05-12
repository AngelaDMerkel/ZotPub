import { request } from '../nas-http.js';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { saveAs } from 'file-saver';
import { useDispatch, useSelector } from 'react-redux';
import { Button, FocusTrap, Icon, ProgressRing, Spinner } from 'web-common/components';
import Modal from '../ui/modal';
import { toggleNavbar } from '../../actions';
import { jobURL, linkedFile } from './transport';
import { reportCSV } from './report';
import useDirectoryImport from './use-import';
import { ImportNaming, useImportNaming } from '../nas-pdf-naming';

const counts = [
  ['collections', 'Collections'],
  ['references', 'References'],
  ['notes', 'Notes'],
  ['documents', 'Documents and snapshots'],
  ['images', 'Images embedded in notes'],
  ['annotations', 'Document annotations'],
];

function Counts({ values }) {
  return (
    <ul aria-label='Import counts'>
      {values.map(([label, value]) => (
        <li className='flex-row justify-content-between' key={label}>
          <span>{label}</span>
          <span>{value}</span>
        </li>
      ))}
    </ul>
  );
}

// Echo the roof and plinth of Zotero's My Library icon, with an inward import arrow.
export function ImportLauncher({ onKeyDown }) {
  return (
    <Button
      icon
      className='hidden-md-down'
      data-nas-library-import=''
      tabIndex={-2}
      title='Import entire Zotero library…'
      aria-label='Import entire Zotero library…'
      aria-haspopup='dialog'
      onKeyDown={onKeyDown}
      onClick={() => {
        location.hash = 'nas-import';
      }}
    >
      <svg className='icon' width='16' height='16' viewBox='0 0 16 16' aria-hidden='true' focusable='false'>
        <path
          fill='currentColor'
          fillRule='evenodd'
          d='M8.5 0 16 3.5V5H1V3.5L8.5 0Zm0 1.3L3.1 3.9h10.8L8.5 1.3Z'
        />
        <path fill='currentColor' d='M3 5h1v1.25H3zm6 0h1.25v8H9zm3 0h1.25v8H12zM3 13h12v1H3zm-2 2h15v1H1z' />
        <path fill='currentColor' d='M4.65 6.55 7.6 9.5l-2.95 2.95-.85-.85 1.5-1.5H0V8.9h5.3l-1.5-1.5z' />
      </svg>
    </Button>
  );
}

export default function DirectoryImport() {
  const dispatch = useDispatch();
  const small = useSelector((s) => s.device.isTouchOrSmall);
  const { view, change, open, hide, cancel, choose, start, pause, retry, recover, rescan } =
    useDirectoryImport();
  const { page, job, message } = view;
  const naming = useImportNaming(job, page === 'review');
  const awaitingNaming = page === 'review' && naming.value === null;
  const missing = job?.missing || [];
  const [explicitFileKey, setExplicitFileKey] = useState(null);
  const sourceInput = useRef(null), linkedInput = useRef(null), replacementInput = useRef(null);
  const sourceResume = useRef(false), replacement = useRef(null), body = useRef(null);
  const restoringRow = useRef(false), downloadRequest = useRef(null);

  useEffect(() => {
    function route() {
      if (location.hash === '#nas-import') {
        dispatch(toggleNavbar(false));
        open();
      } else hide();
    }
    route();
    window.addEventListener('hashchange', route);
    return () => {
      window.removeEventListener('hashchange', route);
      downloadRequest.current?.abort();
    };
  }, [dispatch, open, hide]);

  const close = useCallback(() => {
    downloadRequest.current?.abort();
    hide();
    // Preserve a paused transfer or background commit for the next opening of the dialog.
    if (!['paused', 'reselect', 'commit'].includes(page)) cancel();
    history.replaceState(null, '', location.pathname + location.search);
    requestAnimationFrame(() => {
      const choices = document.querySelectorAll('.navbar [data-nas-library-import], button.navbar-toggle');
      Array.from(choices).find((el) => el.getClientRects().length)?.focus();
    });
  }, [page, hide, cancel]);

  useEffect(() => {
    if (!restoringRow.current || (page !== 'resolve' && page !== 'review')) return;
    restoringRow.current = false;
    (body.current?.querySelector('[data-locate]') || body.current)?.focus();
  }, [page, missing.length]);

  function selectSource(resume = false) {
    sourceResume.current = resume;
    sourceInput.current?.click();
  }
  function onSource(event) {
    const files = Array.from(event.target.files);
    event.target.value = '';
    if (!files.length) return;
    setExplicitFileKey(null);
    choose(files, sourceResume.current);
  }
  function locate(doc) {
    replacement.current = doc;
    if (doc.kind === 'linked' && explicitFileKey !== doc.key) linkedInput.current?.click();
    else replacementInput.current?.click();
  }
  function onReplacement(event, directory) {
    const files = Array.from(event.target.files);
    event.target.value = '';
    const doc = replacement.current;
    if (!files.length || !doc) return;
    const file = directory ? linkedFile(files, doc) : files[0];
    if (!file) {
      setExplicitFileKey(doc.key);
      change({ message: 'Select Locate again to choose ' + doc.name + ' directly.' });
      return;
    }
    restoringRow.current = true;
    setExplicitFileKey(null);
    recover(doc, file);
  }
  async function report() {
    downloadRequest.current?.abort();
    const controller = new AbortController();
    downloadRequest.current = controller;
    try {
      const data = await request(jobURL(job.id, '/report'), 'GET', controller.signal);
      saveAs(new Blob([reportCSV(data)], { type: 'text/csv;charset=utf-8' }), 'zotero-import-report.csv');
    } catch (err) {
      if (!controller.signal.aborted) change({ message: err.message });
    }
  }

  const locating = page === 'resolve', copying = page === 'progress';
  const blocked = copying || page === 'recovery-upload';
  const goBack = () => change({ page: 'review', message: '' });
  const dismiss = locating ? goBack : close;
  const title = {
    choose: 'Import Zotero Library',
    scan: 'Checking Zotero folder',
    problem: 'Check the source library',
    review: 'Review library import',
    resolve: 'Locate missing documents',
    progress: 'Importing Zotero library',
    'recovery-upload': 'Locating document',
    paused: 'Transfer paused',
    reselect: 'Resume library import',
    commit: 'Verifying import',
    done: job?.report?.checks?.missing ? 'Imported with missing files' : 'Import complete',
  }[page] || 'Import Zotero Library';
  const actions = {
    choose: ['Choose folder…', 'Choose…', () => selectSource()],
    scan: ['Cancel', 'Cancel', close],
    problem: job?.inventory && ['invalid', 'unresolved', 'verification'].includes(job.error?.code)
      ? ['Review files…', 'Review…', rescan]
      : ['Choose another folder…', 'Choose…', () => selectSource()],
    reselect: ['Choose original folder…', 'Choose…', () => selectSource(true)],
    review: [
      missing.length
        ? 'Import available items'
        : job?.previouslyImported
        ? 'Verify existing import'
        : 'Import library',
      !missing.length && job?.previouslyImported ? 'Verify' : 'Import',
      () => start(job, naming.value),
    ],
    resolve: ['Back to review', 'Back', goBack],
    progress: ['Pause transfer', 'Pause', () => pause()],
    'recovery-upload': ['Pause transfer', 'Pause', () => pause(true)],
    paused: message === 'Transfer paused.'
      ? ['Resume transfer', 'Resume', retry]
      : ['Retry transfer', 'Retry', retry],
    commit: ['Close', 'Close', close],
    done: ['Done', 'Done', close],
  };
  const [label, shortLabel, perform] = actions[page] || [];
  const showCancel = !blocked && !['done', 'scan', 'commit'].includes(page);
  const heading = <h4 className='modal-title truncate'>{small && locating ? 'Missing files' : title}</h4>;
  const download = <Button className='btn-link' onClick={report}>Download report</Button>;
  const locateFiles = page === 'review' && missing.length > 0
    ? (
      <Button className='btn-link' onClick={() => change({ page: 'resolve', message: '' })}>
        Locate files…
      </Button>
    )
    : null;
  const inv = job?.inventory;
  const checks = job?.report?.checks;
  const kept = Object.values(job?.report?.preserved || {}).reduce((total, n) => total + Number(n), 0);
  return (
    <Modal
      isOpen={page !== 'closed'}
      className='modal-touch'
      contentLabel={title}
      overlayClassName='modal-centered modal-scrollable modal-slide'
      shouldCloseOnOverlayClick={false}
      shouldCloseOnEsc={!blocked}
      onRequestClose={blocked ? undefined : dismiss}
      onAfterOpen={() => body.current?.focus()}
    >
      <FocusTrap>
        <div className='modal-header'>
          {small
            ? (
              <>
                <div className='modal-header-left'>
                  {showCancel && (
                    <Button
                      className='btn-link'
                      aria-label={locating ? 'Back to review' : 'Cancel'}
                      onClick={dismiss}
                    >
                      {locating ? 'Back' : 'Cancel'}
                    </Button>
                  )}
                </div>
                <div className='modal-header-center'>{heading}</div>
                <div className='modal-header-right'>
                  {!locating && perform && (
                    <Button
                      className='btn-link'
                      aria-label={label}
                      disabled={awaitingNaming}
                      onClick={perform}
                    >
                      {shortLabel}
                    </Button>
                  )}
                </div>
              </>
            )
            : (
              <>
                {heading}
                {!blocked && (
                  <Button
                    icon
                    className='close'
                    aria-label={locating ? 'Back to review' : 'Close dialog'}
                    onClick={dismiss}
                  >
                    <Icon type='16/close' width='16' height='16' />
                  </Button>
                )}
              </>
            )}
        </div>
        <div className='modal-body' aria-live='polite' ref={body} tabIndex={-1}>
          <input
            type='file'
            multiple
            webkitdirectory=''
            hidden
            data-zotero-source=''
            ref={sourceInput}
            onChange={onSource}
          />
          <input
            type='file'
            multiple
            webkitdirectory=''
            hidden
            data-linked-directory=''
            ref={linkedInput}
            onChange={(e) => onReplacement(e, true)}
          />
          <input
            type='file'
            hidden
            data-replacement-file=''
            ref={replacementInput}
            onChange={(e) => onReplacement(e, false)}
          />
          {page === 'choose' && (
            <>
              Quit Zotero, then choose the folder containing <code>zotero.sqlite</code>.
            </>
          )}
          {page === 'scan' && view.label}
          {page === 'review' && inv && (
            <>
              <p>
                <Icon type='16/folder' width='16' height='16' /> {job.folder} · My Library
              </p>
              <Counts
                values={[...counts.map(([k, name]) => [name, inv[k]]), ['Missing documents', missing.length]]}
              />
              <ImportNaming setting={naming} />
              {locateFiles && <div>Missing documents will be listed in the report.</div>}
              {small && locateFiles}
              {job.previouslyImported && <div>Previously imported. Existing edits will be kept.</div>}
            </>
          )}
          {locating && (
            <ul aria-label='Missing documents'>
              {missing.map((doc) => (
                <li className='flex-row justify-content-between align-items-center' key={doc.key}>
                  <span className='truncate' title={doc.name + ' — ' + doc.parentTitle}>{doc.name}</span>
                  <Button
                    className='btn-link'
                    data-locate=''
                    aria-label={'Locate ' + doc.name}
                    title={(doc.kind === 'linked' ? 'Locate linked file' : 'Choose ' + doc.key + '.zip') +
                      ' — ' + doc.parentTitle}
                    onClick={() =>
                      locate(doc)}
                  >
                    Locate…
                  </Button>
                </li>
              ))}
            </ul>
          )}
          {(copying || page === 'recovery-upload') && (
            <div className='flex-row justify-content-between align-items-center'>
              <span>
                <ProgressRing value={view.percent} max={100} aria-label='Transfer progress' /> {view.label}
              </span>
              <span>{view.percent}%</span>
            </div>
          )}
          {page === 'commit' && (
            <div>
              <Spinner /> {view.label}
            </div>
          )}
          {page === 'done' && checks && inv && (
            <>
              {job.previouslyImported && <p>Library already imported</p>}
              <Counts
                values={[
                  ['Notes verified', checks.notes + ' / ' + inv.notes],
                  ['File checksums matched', checks.files + ' / ' + (inv.documents + inv.images)],
                  ['Annotation links verified', checks.annotations + ' / ' + inv.annotations],
                  ['Missing files', checks.missing],
                  ...(kept ? [['Local changes preserved', kept]] : []),
                ]}
              />
              {small && download}
            </>
          )}
          {message && <p role='status'>{message}</p>}
        </div>
        {!small && !locating && perform && (
          <div className='modal-footer justify-content-end'>
            {locateFiles && <div className='modal-footer-left'>{locateFiles}</div>}
            {page === 'done' && <div className='modal-footer-left'>{download}</div>}
            <Button className='btn-lg btn-secondary' disabled={awaitingNaming} onClick={perform}>
              {label}
            </Button>
          </div>
        )}
      </FocusTrap>
    </Modal>
  );
}
