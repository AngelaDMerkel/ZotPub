import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useDispatch, useSelector } from 'react-redux';
import { Button, FocusTrap, Icon } from 'web-common/components';
import Modal from '../ui/modal';
import { toggleNavbar } from '../../actions';
import { libraryURL, request } from '../nas-http.js';

export function TransferLauncher({ action, onKeyDown }) {
  const exporting = action === 'export';
  const label = exporting ? 'Export for Zotero Desktop…' : 'Import entire Zotero library…';
  return (
    <Button icon className='hidden-md-down' tabIndex={-2} title={label} aria-label={label}
      aria-haspopup='dialog' onKeyDown={onKeyDown} onClick={() => { location.hash = 'nas-' + action; }}
      style={{ width: 30, minWidth: 30, paddingLeft: 5, paddingRight: 5 }}
      data-nas-library-import={exporting ? undefined : ''} data-nas-library-export={exporting ? '' : undefined}>
      <svg className='icon' width='18' height='16' viewBox='0 0 18 16' aria-hidden='true'
        focusable='false' fill='currentColor' style={{ color: 'var(--color-shade-8)' }}>
        <path transform='translate(2 0) scale(1 .8)' fillRule='evenodd'
          d='M2 5V3L8.5 0 15 3V5ZM3 4H14V3.64L8.5 1.1 3 3.64Z' />
        <path d='M5 4h1v3H5zm0 6h1v3H5zm10-6h1v9h-1zM4 13h13v1H4zm-1 2h15v1H3z' />
        {/* The unscaled arrow from Zotero's 16/import.svg, mirrored for export. */}
        <path transform={exporting ? 'translate(10.207 -2) scale(-1 1)' : 'translate(2 -2)'}
          d='M6.70702 7L10.207 10.5 6.70704 14 6 13.2928 8.29283 11H0v-1h8.29281L6 7.70719Z' />
      </svg>
    </Button>
  );
}

export default function DesktopExport() {
  const dispatch = useDispatch();
  const small = useSelector(s => s.device.isTouchOrSmall);
  const [open, setOpen] = useState(false);
  const [libraryKey, setLibraryKey] = useState(null);
  const library = useSelector(s => s.config.libraries.find(l => l.key === libraryKey));
  const groupID = /^g([1-9]\d*)$/.exec(libraryKey)?.[1];
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const pending = useRef(null);
  const body = useRef(null);

  useEffect(() => {
    function route() {
      const active = location.hash === '#nas-export';
      if (active) {
        // Pin the same scope used by the route when the dialog opens.
        const group = /^\/groups\/([1-9]\d*)(?:\/|$)/.exec(location.pathname);
        setLibraryKey(group ? 'g' + group[1] : location.pathname.startsWith('/groups/') ? null : 'u1');
        dispatch(toggleNavbar(false));
      }
      else pending.current?.abort();
      setOpen(active);
      setMessage('');
    }
    route();
    window.addEventListener('hashchange', route);
    return () => {
      pending.current?.abort();
      window.removeEventListener('hashchange', route);
    };
  }, [dispatch]);

  const close = useCallback(() => {
    pending.current?.abort();
    setOpen(false);
    history.replaceState(null, '', location.pathname + location.search);
    requestAnimationFrame(() => {
      const choices = document.querySelectorAll('.navbar [data-nas-library-export], button.navbar-toggle');
      Array.from(choices).find(el => el.getClientRects().length)?.focus();
    });
  }, []);

  async function download() {
    if (pending.current || !library) return;
    const controller = new AbortController();
    pending.current = controller;
    setBusy(true);
    setMessage('Preparing your download…');
    try {
      const endpoint = '/api/desktop-exports';
      const result = await request(endpoint, 'POST', controller.signal, undefined, undefined, libraryKey);
      if (controller.signal.aborted) return;
      if (!result.url?.startsWith(libraryURL(endpoint, libraryKey) + '/')) throw new Error('The export library changed.');
      const link = document.createElement('a');
      link.href = result.url;
      link.download = result.filename || (groupID ? 'Zotero Desktop - Group ' + groupID + '.zip' : 'Zotero Desktop.zip');
      document.body.append(link);
      link.click();
      link.remove();
      if (result.missing) {
        setMessage('Download started. See export-report.txt in the ZIP for attachments that need attention.');
      } else close();
    } catch (err) {
      if (!controller.signal.aborted) setMessage(err.message);
    } finally {
      pending.current = null;
      setBusy(false);
    }
  }

  const heading = <h4 className='modal-title truncate'>{small ? 'Export Library' : 'Export for Zotero Desktop'}</h4>;
  return (
    <Modal isOpen={open} className='modal-touch' contentLabel='Export for Zotero Desktop'
      overlayClassName='modal-centered modal-scrollable modal-slide' shouldCloseOnOverlayClick={false}
      onRequestClose={close} onAfterOpen={() => body.current?.focus()}>
      <FocusTrap>
        <div className='modal-header'>
          {small ? <>
            <div className='modal-header-left'><Button className='btn-link' onClick={close}>Cancel</Button></div>
            <div className='modal-header-center'>{heading}</div>
            <div className='modal-header-right'><Button className='btn-link' aria-label='Download ZIP'
              disabled={busy || !library} onClick={download}>Download</Button></div>
          </> : <>
            {heading}
            <Button icon className='close' aria-label='Close dialog' onClick={close}><Icon type='16/close' width='16' height='16' /></Button>
          </>}
        </div>
        <div className='modal-body' ref={body} tabIndex={-1}>
          <p>Download a copy of <strong>{groupID ? `${library?.name || 'Group'} (group ${groupID})` : 'My Library'}</strong> to open in Zotero Desktop.</p>
          <p>The ZIP contains <code>zotero.sqlite</code> and a <code>storage/</code> folder with your documents. Collections, notes, and annotations are included.</p>
          {message && <p role='status'>{message}</p>}
        </div>
        {!small && <div className='modal-footer justify-content-end'>
          <Button className='btn-lg btn-secondary' disabled={busy || !library} onClick={download}>Download ZIP</Button>
        </div>}
      </FocusTrap>
    </Modal>
  );
}
