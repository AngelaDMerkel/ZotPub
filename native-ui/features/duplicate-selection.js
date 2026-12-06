import { useEffect, useRef } from 'react';
import { useSelector } from 'react-redux';

import { fetchItemsByKeys, navigate } from '../actions';
import { escapeBooleanSearches } from '../common/actions';
import columnProperties from '../constants/column-properties';
import { ERROR_FETCH_SELECTED_ITEMS } from '../constants/actions';
import { request } from './nas-http.js';

let pendingSelection;

function viewParams(state) {
  const { search, qmode, tags } = state.current;
  const column = state.preferences.columns.find(column => column.sort);
  const params = new URLSearchParams({
    format: 'nas-duplicate-set', searchKey: 'nas-duplicates', q: search || '', qmode,
    sort: columnProperties[column?.field]?.sortKey || 'title', direction: column?.sort?.toLowerCase() || 'asc',
  });
  for (const tag of escapeBooleanSearches({ tag: tags }, 'tag').tag) params.append('tag', tag);
  return params;
}

// A new row selection supersedes an outstanding lookup, including an M pressed
// while its matches were loading. An unrelated navigation also invalidates it.
function cancelLookup() {
  pendingSelection?.controller.abort();
  pendingSelection = undefined;
}

export function selectDuplicateSet(cursor, { advance = false } = {}) {
  return async (dispatch, getState) => {
    cancelLookup();
    const { libraryKey, isDuplicates } = getState().current;
    if (!isDuplicates) return;
    const job = { controller: new AbortController() };
    pendingSelection = job;
    const params = viewParams(getState());
    const query = params.toString();
    if (cursor.anchor) params.set('anchor', cursor.anchor);
    if (cursor.position != null) params.set('position', cursor.position);
    const items = advance ? [] : [cursor.anchor];
    dispatch(navigate({ items, noteKey: null, attachmentKey: null, view: 'item-list' }));
    const path = window.location.pathname;
    const selection = getState().current.itemKeys;
    const active = () => pendingSelection === job && window.location.pathname === path &&
      selection === getState().current.itemKeys && !getState().modal.id && query === viewParams(getState()).toString();
    job.active = active;
    try {
      const set = await request('/zapi/users/1/items/top?' + params, 'GET', job.controller.signal,
        undefined, 'Could not load these duplicate matches.', libraryKey);
      if (!active()) return;
      if (!set) {
        dispatch(navigate({ items: [] }, false, false, true));
        dispatch({ type: 'NAS_REFRESH_DUPLICATES' });
        return;
      }
      const missing = set.keys.filter(key => !getState().libraries[libraryKey]?.dataObjects?.[key]);
      if (missing.length && set.keys.length <= 100) {
        await dispatch(fetchItemsByKeys(missing, { limit: 100 }, { current: { libraryKey } }));
        if (!active()) return;
      }
      // The Web Library uses the last selected key as the keyboard cursor.
      const keys = [...set.keys.filter(key => key !== set.anchor), set.anchor];
      dispatch(navigate({ items: keys, view: 'item-list' }, false, advance, true));
      dispatch({ type: 'NAS_DUPLICATE_SELECTION', selection: set, focus: advance });
      if (job.reviewFrom) {
        const root = job.reviewFrom;
        requestAnimationFrame(() => {
          if (getState().current.duplicateSet !== set || !root.contains(document.activeElement)) return;
          root.querySelector('button.nas-merge-button:enabled')?.click();
        });
      }
    } catch (error) {
      if (active()) dispatch({ type: ERROR_FETCH_SELECTED_ITEMS, error: error.message });
    } finally {
      if (pendingSelection === job) pendingSelection = undefined;
    }
  };
}

export function navigateItemSelection(path, expand = true) {
  return (dispatch, getState) => {
    if (expand && path.items?.length === 1 && getState().current.isDuplicates) {
      return dispatch(selectDuplicateSet({ anchor: path.items[0] }));
    }
    cancelLookup();
    return dispatch(navigate(path));
  };
}

export function deferDuplicateReview(root) {
  if (!pendingSelection?.active?.()) return false;
  pendingSelection.reviewFrom = root;
  return true;
}

export function useDuplicateListFocus() {
  const ref = useRef(null);
  const focus = useSelector(state => state.current.duplicateFocus);
  const modal = useSelector(state => state.modal.id);
  useEffect(() => {
    if (!focus || modal || !ref.current) return;
    const root = ref.current;
    root.focus({ preventScroll: true });
    // The selected row can mount after the modal closes and the query refetches.
    const focusRow = () => {
      if (document.activeElement !== root) return true;
      const row = root.querySelector('.item[data-key="' + CSS.escape(focus.anchor) + '"]');
      row?.focus({ preventScroll: true });
      return Boolean(row);
    };
    if (focusRow()) return;
    const observer = new MutationObserver(() => { if (focusRow()) observer.disconnect(); });
    observer.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-key'] });
    return () => observer.disconnect();
  }, [focus, modal]);
  return ref;
}
