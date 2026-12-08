import { useEffect, useState } from 'react';
import { useDispatch, useSelector, useStore } from 'react-redux';
import { Button, FocusTrap } from 'web-common/components';
import { remoteLibraryUpdate, toggleModal } from '../../actions';
import Modal from '../ui/modal';
import { displayValue } from '../nas-item-merge/comparison';
import { request } from '../nas-http.js';

export const PDF_CITATION = 'NAS_PDF_CITATION';

function CitationReview({ libraryKey, attachmentKey }) {
  const dispatch = useDispatch();
  const store = useStore();
  const [review, setReview] = useState(null);
  const [selected, setSelected] = useState([]);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const url = '/api/items/' + encodeURIComponent(attachmentKey) + '/pdf-citation';
  const close = () => dispatch(toggleModal(PDF_CITATION, false));

  useEffect(() => {
    const controller = new AbortController();
    setReview(null);
    setError('');
    request(url, 'GET', controller.signal, undefined, undefined, libraryKey).then(result => {
      if (controller.signal.aborted) return;
      setReview(result);
      setSelected(Object.keys(result.fields).filter(field => field !== result.titleField || !result.title));
    }).catch(err => { if (!controller.signal.aborted) setError(err.message); });
    return () => controller.abort();
  }, [url, libraryKey, attempt]);

  const pick = (field, fromPDF) => setSelected(previous =>
    fromPDF ? [...previous.filter(key => key !== field), field] : previous.filter(key => key !== field));
  async function apply() {
    const activeModal = store.getState().modal;
    setSaving(true);
    try {
      const { version } = await request(url, 'POST', undefined, {token:review.token, fields:selected}, undefined, libraryKey);
      dispatch(remoteLibraryUpdate(libraryKey, version));
      if (store.getState().modal === activeModal) close();
    } catch (err) {
      setReview(null);
      setError(err.message);
    } finally { setSaving(false); }
  }

  function choice(field, fromPDF, value, source) {
    const label = field === review.titleField ? 'Preferred title' : review.labels[field] || field;
    return <label>
      <input type="radio" name={'citation-' + field} checked={selected.includes(field) === fromPDF}
        disabled={saving || (fromPDF && !review.fields[field])}
        aria-label={label + ' from ' + (fromPDF ? 'PDF' : 'current reference') + (value ? ' · ' + value : '')}
        onChange={() => pick(field, fromPDF)} />
      <span>{value || <span className="merge-empty">—</span>}{source && <small>{source}</small>}</span>
    </label>;
  }

  const rows = review ? Object.keys(review.fields).filter(f => f !== review.titleField) : [];
  const canApply = review && selected.some(f => f !== review.titleField || review.fields[f] !== review.title);
  return <Modal isOpen className="nas-merge-desktop" overlayClassName="modal-centered modal-scrollable"
    contentLabel="Find missing citation fields" onRequestClose={() => { if (!saving) close(); }}>
    <FocusTrap>
      <div className="modal-header"><h4 className="modal-title">Find missing citation fields</h4></div>
      <div className="modal-body">
        {review && <div className="merge-table-scroll" role="region" aria-label="Citation comparison" tabIndex={0}>
          <table className="merge-table" style={{'--merge-columns':2}}>
            <caption className="offscreen">Choose the title and missing citation fields to save</caption>
            <colgroup><col className="merge-field-column" /><col /><col /></colgroup>
            <thead><tr><th scope="col">Preferred title</th>
              <th scope="col">{choice(review.titleField, false, review.title, 'Current reference · ' + review.parent)}</th>
              <th scope="col">{choice(review.titleField, true, review.fields[review.titleField], 'PDF attachment · ' + attachmentKey)}</th>
            </tr></thead>
            <tbody>{rows.map(field => <tr key={field}>
              <th scope="row">{review.labels[field] || field}</th><td>{choice(field, false, '')}</td>
              <td>{choice(field, true, displayValue(review.fields[field]))}</td>
            </tr>)}</tbody>
          </table>
          {!rows.length && <p>No missing citation fields found.</p>}
        </div>}
        {!review && !error && <p role="status">Reading PDF citation…</p>}
        {error && <p role="alert">{error}</p>}
      </div>
      <div className="modal-footer justify-content-end">
        <Button className="btn-default" onClick={close} disabled={saving}>Cancel</Button>
        {error ? <Button className="btn-secondary" onClick={() => setAttempt(n => n + 1)}>Review again</Button> :
          <Button className="btn-secondary" disabled={saving || !canApply} onClick={apply}>{saving ? 'Saving…' : 'Add fields'}</Button>}
      </div>
    </FocusTrap>
  </Modal>;
}

export default function CitationDialog() {
  const modal = useSelector(state => state.modal);
  return modal.id === PDF_CITATION && <CitationReview key={modal.libraryKey + '/' + modal.attachmentKey}
    libraryKey={modal.libraryKey} attachmentKey={modal.attachmentKey} />;
}
