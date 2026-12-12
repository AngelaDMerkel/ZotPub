import React, { useEffect, useRef, useState } from 'react';
import { useDispatch, useSelector } from 'react-redux';
import { Button, FocusTrap, Icon } from 'web-common/components';
import { toggleModal, toggleNavbar } from '../../actions';
import { SETTINGS } from '../../constants/modals';
import Modal from '../ui/modal';
import { ReviewCounts } from '../nas-library-import';

const openReview = new EventTarget();

export function requestFirstReview() {
  openReview.dispatchEvent(new Event('open'));
}

function formatBytes(bytes) {
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1024 ** 2) {
    return (bytes / 1024).toLocaleString(undefined, { maximumFractionDigits: 1 }) + ' KiB';
  }
  return (bytes / 1024 ** 2).toLocaleString(undefined, { maximumFractionDigits: 1 }) + ' MiB';
}

function counts(plan) {
  return [
    ['Records to download', plan.downloads],
    ['Records to upload', plan.uploads],
    ...(plan.files
      ? [
        ['Files to download', 'Up to ' + plan.files.downloads],
        ['Files to upload', 'Up to ' + plan.files.uploads],
        ['Estimated upload size', 'Up to ' + formatBytes(plan.files.bytes)],
      ]
      : [['Attachment file transfers', 'Off']]),
    ['Existing records matched', plan.matched],
    ['Previously merged references', plan.previousMerges],
    ['Possible duplicate references to upload', plan.duplicateReferences],
    ['Possible duplicate files to upload', plan.duplicateFiles],
    ...(plan.counterparts ? [['New copies to preserve conflicting edits', plan.counterparts]] : []),
    ...(plan.conflicts ? [['Records held for review', plan.conflicts]] : []),
  ];
}

export default function FirstSync({ state, submit }) {
  const dispatch = useDispatch();
  const small = useSelector((s) => s.device.isTouchOrSmall);
  const modal = useSelector((s) => s.modal.id);
  const body = useRef(null), fromSettings = useRef(false);
  const [open, setOpen] = useState(false), [dismissed, setDismissed] = useState(null);
  const [sending, setSending] = useState(false);
  const plan = state.enabled && state.review && state.comparison;

  useEffect(() => {
    function requested() {
      fromSettings.current = true;
      setDismissed(null);
    }
    openReview.addEventListener('open', requested);
    return () => openReview.removeEventListener('open', requested);
  }, []);

  useEffect(() => {
    if (!plan) {
      setOpen(false);
      if (!state.enabled) {
        setDismissed(null);
        fromSettings.current = false;
      }
      return;
    }
    if (open || dismissed === plan.token || state.busy) return;
    if (modal === SETTINGS && fromSettings.current) {
      dispatch(toggleModal(SETTINGS, false));
      return;
    }
    if (
      modal ||
      [...document.querySelectorAll('.ReactModalPortal [role="dialog"]')].some((el) =>
        el.getClientRects().length
      )
    ) return;
    fromSettings.current = false;
    dispatch(toggleNavbar(false));
    setOpen(true);
  }, [state, plan, open, dismissed, modal, dispatch]);

  function close() {
    setDismissed(plan.token);
    setOpen(false);
    requestAnimationFrame(() => {
      [...document.querySelectorAll('.zotpub-sync-button, .navbar .navbar-toggle')].find((el) =>
        el.getClientRects().length
      )?.focus();
    });
  }
  async function confirm() {
    if (sending || state.busy) return;
    setSending(true);
    try {
      await submit('POST', { reviewToken: plan.token });
    } finally {
      setSending(false);
    }
  }
  if (!open || !plan) return null;
  const busy = sending || state.busy;
  const title = <h4 className='modal-title truncate'>Review first sync</h4>;
  return (
    <Modal
      isOpen
      className='modal-touch'
      contentLabel='Review first sync'
      overlayClassName='modal-centered modal-scrollable modal-slide'
      shouldCloseOnOverlayClick={false}
      shouldCloseOnEsc={!busy}
      onRequestClose={busy ? undefined : close}
      onAfterOpen={() => body.current?.focus()}
    >
      <FocusTrap>
        <div className='modal-header'>
          {small
            ? (
              <>
                <div className='modal-header-left'>
                  <Button className='btn-link' disabled={busy} onClick={close}>Cancel</Button>
                </div>
                <div className='modal-header-center'>{title}</div>
                <div className='modal-header-right'>
                  <Button aria-label='Confirm sync' className='btn-link' disabled={busy} onClick={confirm}>
                    Confirm
                  </Button>
                </div>
              </>
            )
            : (
              <>
                {title}
                <Button icon className='close' aria-label='Close dialog' disabled={busy} onClick={close}>
                  <Icon type='16/close' width='16' height='16' />
                </Button>
              </>
            )}
        </div>
        <div className='modal-body' ref={body} tabIndex={-1}>
          <p>
            <Icon type='16/library' width='16' height='16' /> Zotero account · {plan.username}
          </p>
          <ReviewCounts label='Sync counts' values={counts(plan)} />
          {plan.inheritedGroups?.length > 0 && (
            <p>
              Confirming also starts sync for {plan.inheritedGroups.map(group => `${group.name} (${group.id})`).join(', ')}. Group transfers are separate from these counts.
            </p>
          )}
          {state.phase === 'Sync paused' && <p role='status'>{state.detail}</p>}
        </div>
        {!small && (
          <div className='modal-footer justify-content-end'>
            <div className='modal-footer-left'>
              <Button className='btn-link' disabled={busy} onClick={close}>Cancel</Button>
            </div>
            <Button className='btn-lg btn-secondary' disabled={busy} onClick={confirm}>Confirm sync</Button>
          </div>
        )}
      </FocusTrap>
    </Modal>
  );
}
