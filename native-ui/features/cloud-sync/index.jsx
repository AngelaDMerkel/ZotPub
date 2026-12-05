import React, { useEffect, useId, useRef, useState, useSyncExternalStore } from 'react';
import { useSelector } from 'react-redux';
import { createPortal } from 'react-dom';
import { Icon, Switcher } from 'web-common/components';
import FirstSync, { requestFirstReview } from './first-sync';
import { request, libraryURL } from '../nas-http';

const available = JSON.parse(document.getElementById('zotero-web-library-config')?.textContent || '{}')
  .zoteroSyncAvailable === true;
const endpoint = '/api/zotero-sync';
const listeners = new Set();
const initialStatus = { enabled: false, loaded: false, phase: 'Ready to sync', detail: '', last: '', busy: false };
let status = initialStatus, scope;
let timer, epoch = 0, submitting = false;

function publish(update) {
  status = update;
  for (const listener of listeners) listener();
}
async function poll() {
  const generation = epoch;
  try {
    const data = await request(endpoint, 'GET');
    if (generation === epoch) publish({ ...data, loaded: true });
  } catch (error) {
    if (generation === epoch) publish({ ...status, phase: 'Status unavailable', detail: error.message });
  } finally {
    schedule();
  }
}
function schedule() {
  clearTimeout(timer);
  if (!submitting && listeners.size) {
    timer = setTimeout(poll, status.busy ? 350 : status.enabled ? 2000 : 10000);
  }
}
function subscribe(listener) {
  if (!available) return () => {};
  listeners.add(listener);
  if (listeners.size === 1) poll();
  return () => {
    listeners.delete(listener);
    if (!listeners.size) clearTimeout(timer);
  };
}
async function action(method, body) {
  if (!available || submitting) return false;
  submitting = true;
  clearTimeout(timer);
  const generation = ++epoch;
  try {
    const data = await request(endpoint, method, undefined, body);
    if (generation === epoch) publish({ ...data, loaded: true });
    return true;
  } catch (error) {
    if (method === 'PUT') {
      try {
        const current = await request(endpoint, 'GET');
        if (generation === epoch) publish({ ...current, loaded: true });
        if (current.enabled === body.enabled) return true;
      } catch {
        // Keep the last confirmed switch value until polling reconnects.
      }
    } else if (generation === epoch) publish({ ...status, phase: 'Sync paused', detail: error.message });
    return false;
  } finally {
    submitting = false;
    schedule();
  }
}
function useStatus() {
  const key = useSelector(state => state.current.libraryKey || state.config.defaultLibraryKey);
  const url = libraryURL(endpoint, key);
  useEffect(() => {
    if (url === scope) return;
    scope = url;
    epoch++;
    publish(initialStatus);
    if (available) poll();
  }, [url]);
  return useSyncExternalStore(subscribe, () => scope === url ? status : initialStatus);
}
function detail(state) {
  if (state.detail) return state.detail;
  if (state.busy && state.total) {
    const unit = state.phase.endsWith('collections')
      ? 'collections'
      : state.phase.endsWith('files')
      ? 'files'
      : 'items';
    return state.done + ' of ' + state.total + ' ' + unit;
  }
  if (state.last) {
    return 'Last synced at ' +
      new Date(state.last).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  }
  return state.busy ? '' : 'No sync yet';
}
function SyncSwitch() {
  const state = useStatus(), id = useId();
  const [saving, setSaving] = useState(false), [failure, setFailure] = useState(0);
  const [showFailure, setShowFailure] = useState(false);
  useEffect(() => {
    if (!showFailure) return;
    const timeout = setTimeout(() => setShowFailure(false), 3000);
    return () => clearTimeout(timeout);
  }, [failure, showFailure]);
  async function change(enabled) {
    setSaving(true);
    try {
      setShowFailure(false);
      if (!await action('PUT', { enabled })) {
        setFailure((n) => n + 1);
        setShowFailure(true);
      } else if (enabled) requestFirstReview();
    } finally {
      setSaving(false);
    }
  }
  return (
    <div className='form-group'>
      <label className='col-form-label' htmlFor={id}>Sync with zotero.org</label>
      <div className='switcher-container zotpub-sync-switch'>
        {showFailure && (
          <span key={'error-' + failure} className='zotpub-sync-failure' role='alert'>Failed</span>
        )}
        <Switcher
          key={failure}
          id={id}
          checked={state.enabled}
          disabled={!state.loaded || saving}
          onToggle={change}
        />
      </div>
    </div>
  );
}
export function SyncSetting() {
  return available ? <SyncSwitch /> : null;
}

function DesktopAction({ state, onKeyDown }) {
  const button = useRef(null), tooltip = useRef(null), hideTimer = useRef(), id = useId();
  const [open, setOpen] = useState(false), [position, setPosition] = useState({ top: 0, left: 0, arrow: 0 });
  function hide() {
    clearTimeout(hideTimer.current);
    setOpen(false);
  }
  function show() {
    clearTimeout(hideTimer.current);
    setOpen(true);
  }
  function leave() {
    if (!button.current?.matches(':focus-visible')) hideTimer.current = setTimeout(hide, 160);
  }
  useEffect(() => () => clearTimeout(hideTimer.current), []);
  React.useLayoutEffect(() => {
    if (!open) return;
    function place() {
      const rect = button.current?.getBoundingClientRect(), tip = tooltip.current;
      if (!rect?.width || !tip) {
        hide();
        return;
      }
      const center = rect.left + rect.width / 2;
      const left = Math.max(
        6,
        Math.min(center - tip.offsetWidth / 2, document.documentElement.clientWidth - tip.offsetWidth - 6),
      );
      setPosition({ left, top: rect.bottom + 1, arrow: center - left - 8 });
    }
    place();
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    return () => {
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', place, true);
    };
  }, [open, state.phase, state.detail, state.total]);
  return (
    <>
      <button
        type='button'
        ref={button}
        className='btn btn-icon hidden-md-down zotpub-sync-button'
        aria-label='Sync with zotero.org'
        aria-busy={state.busy}
        aria-describedby={open ? id : undefined}
        onPointerEnter={show}
        onPointerLeave={leave}
        onFocus={show}
        onBlur={hide}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            hide();
            e.stopPropagation();
          } else onKeyDown?.(e);
        }}
        onClick={() => {
          show();
          if (!state.busy) activate(state);
        }}
      >
        <Icon type='16/refresh' width='16' height='16' />
      </button>
      {open &&
        createPortal(
          <div
            ref={tooltip}
            id={id}
            role='tooltip'
            className='popover popover-bottom show zotpub-sync-status'
            style={{ left: position.left, top: position.top }}
            onPointerEnter={show}
            onPointerLeave={leave}
          >
            <div aria-hidden='true' className='popover-arrow' style={{ left: position.arrow }} />
            <div className='popover-inner'>
              <div className='popover-body'>
                <strong>{state.phase}</strong>
                {detail(state) && <span>{detail(state)}</span>}
                {state.busy && state.total > 0 && (
                  <progress value={state.done} max={state.total} aria-label='Items in this phase' />
                )}
              </div>
            </div>
          </div>,
          document.body,
        )}
    </>
  );
}
function activate(state) {
  if (state.review && state.comparison) requestFirstReview();
  else action('POST');
}
function Action({ mobile, onKeyDown }) {
  const state = useStatus();
  if (!mobile) {
    return (
      <>
        {state.enabled && <DesktopAction state={state} onKeyDown={onKeyDown} />}
        <FirstSync state={state} submit={action} />
      </>
    );
  }
  if (!state.enabled) return null;
  let text = state.phase;
  if (state.phase === 'Ready to sync') text = 'Sync with zotero.org';
  else if (state.phase === 'Up to date' && state.last) {
    text += ' · ' +
      new Date(state.last).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  } else if (state.detail || state.busy && state.total) {
    if (state.busy) text = text.replace(/ (changes|items|collections|files)$/, '');
    text += ' · ' + detail(state);
  }
  return (
    <li className='nav-item'>
      <a
        href='#zotero-sync'
        className='nav-link'
        aria-busy={state.busy}
        onKeyDown={onKeyDown}
        onClick={(e) => {
          e.preventDefault();
          if (!state.busy) activate(state);
        }}
      >
        {text}
      </a>
    </li>
  );
}
export function SyncAction(props) {
  return available ? <Action {...props} /> : null;
}
