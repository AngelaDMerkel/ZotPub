import { useEffect, useState } from 'react';
import { useDispatch, useStore } from 'react-redux';
import { navigate, remoteLibraryUpdate, toggleModal, triggerSelectMode } from '../../actions';
import { request } from '../nas-http.js';

// Each dialog owns its choices. Both fetch a fresh proposal and token on
// retry, and only an explicit save may consume that token.
export function useCitationReview(modal, url, initialize, body) {
  const { id, libraryKey, prepared } = modal;
  const dispatch = useDispatch(), store = useStore();
  const [review, setReview] = useState(null);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const close = () => dispatch(toggleModal(id, false));
  const retry = () => setAttempt(n => n + 1);
  const clear = () => { setReview(null); setError(''); };

  useEffect(() => {
    const controller = new AbortController();
    clear();
    request(url, body ? 'POST' : 'GET', controller.signal, body, undefined, libraryKey).then(result => {
      if (controller.signal.aborted) return;
      initialize(result);
      setReview(result);
    }).catch(err => { if (!controller.signal.aborted) setError(err.message); });
    return () => controller.abort();
  }, [libraryKey, url, body, initialize, attempt]);

  async function save(endpoint, selection) {
    const path = window.location.pathname;
    setSaving(true);
    try {
      // A confirmed write can outlive the dialog. Always refresh its library,
      // but never close a replacement modal or navigate away from a new view.
      const { key, version } = await request(endpoint, 'POST', undefined,
        { token:review.token, ...selection }, undefined, libraryKey);
      dispatch(remoteLibraryUpdate(libraryKey, version));
      const { modal:active, current } = store.getState();
      if (active !== modal) return;
      close();
      if (window.location.pathname !== path || current.libraryKey !== libraryKey ||
          !!current.isMetadataReview !== !!prepared) return;
      // Only parent creation returns a new key. Save in place for manual
      // field reviews and clear the completed selection in Metadata Review.
      if (prepared || key) {
        dispatch(triggerSelectMode(false));
        dispatch(navigate({ items:prepared ? [] : [key], attachmentKey:null, noteKey:null,
          view:prepared ? 'item-list' : 'item-details' }, false));
      }
    } catch (err) {
      if (store.getState().modal !== modal) return;
      setReview(null);
      setError(err.message);
    } finally { setSaving(false); }
  }

  return { review, error, saving, close, retry, clear, save };
}
