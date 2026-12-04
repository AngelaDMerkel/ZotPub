import { useEffect, useRef, useState } from 'react';
import { useDispatch, useSelector } from 'react-redux';
import { Button, FocusTrap } from 'web-common/components';
import { remoteLibraryUpdate, toggleModal } from '../../actions';
import { SETTINGS } from '../../constants/modals';
import Modal from '../ui/modal';
import { request } from '../nas-http.js';

export const REVIEW_DUPLICATES = 'NAS_REVIEW_DUPLICATES';

export function DuplicateLauncher() {
  const dispatch = useDispatch();
  const writable = useSelector(state => state.config.libraries.some(library =>
    library.key === state.config.defaultLibraryKey && !library.isReadOnly));
  return writable && <div className="form-group">
    <span className="col-form-label">Duplicate Articles</span>
    <Button className="btn-link" aria-haspopup="dialog" onClick={() => dispatch(toggleModal(REVIEW_DUPLICATES, true))}>
      Preview merges…
    </Button>
  </div>;
}

function PairList({ entries, label }) {
  if (!entries.length) return null;
  return <details>
    <summary>{label} ({entries.length})</summary>
    <ul>{entries.map(entry => <li key={entry.doi}>
      <strong>{entry.title || entry.doi}</strong>
      {entry.title && <small>{entry.doi}</small>}
      {entry.reason ? <><small>{entry.keys.join(', ')}</small>{entry.reason}</> :
        <small>Keep {entry.items[0].key} · Merge {entry.items[1].key}</small>}
    </li>)}</ul>
  </details>;
}

function DuplicateReview() {
  const dispatch = useDispatch();
  const library = useSelector(state => state.config.defaultLibraryKey);
  const compact = useSelector(state => state.device.isTouchOrSmall);
  const [scan, setScan] = useState(0);
  const [preview, setPreview] = useState(null);
  const [error, setError] = useState('');
  const [progress, setProgress] = useState(null);
  const [applying, setApplying] = useState(false);
  const stop = useRef(false);
  const inFlight = useRef(false);

  useEffect(() => {
    const controller = new AbortController();
    setPreview(null);
    setProgress(null);
    setError('');
    request('/api/duplicates/preview', 'GET', controller.signal)
      .then(result => { if (!controller.signal.aborted) setPreview(result); })
      .catch(err => { if (!controller.signal.aborted) setError(err.message); });
    return () => { controller.abort(); stop.current = true; };
  }, [scan]);

  async function apply() {
    if (inFlight.current) return;
    inFlight.current = true;
    stop.current = false;
    setApplying(true);
    let merged = 0;
    let version = 0;
    const skipped = [];
    const report = () => setProgress({ merged, skipped: [...skipped] });
    report();
    try {
      for (const pair of preview.eligible) {
        if (stop.current) break;
        try {
          const result = await request('/api/duplicates/apply', 'POST', undefined, { items: pair.items });
          merged++;
          version = result.version;
        } catch (err) {
          if (![400, 409, 413].includes(err.status)) throw err;
          skipped.push({ ...pair, keys: pair.items.map(item => item.key), reason: err.message });
        }
        report();
      }
    } catch (err) {
      setError(err.message + ' Scan again to check the current library.');
    } finally {
      if (version) dispatch(remoteLibraryUpdate(library, version));
      inFlight.current = false;
      setApplying(false);
    }
  }

  const waiting = !preview && !error;
  const total = preview?.eligible.length || 0;
  const remaining = progress && total - progress.merged - progress.skipped.length;
  const close = () => { if (!inFlight.current) dispatch(toggleModal(SETTINGS, true)); };
  return <Modal isOpen className={compact ? 'modal-touch nas-duplicate-review' : 'nas-duplicate-review'}
    contentLabel="Duplicate articles" overlayClassName="modal-centered modal-scrollable" onRequestClose={close}>
    <FocusTrap>
      <div className="modal-header"><h4 className="modal-title">Duplicate articles</h4></div>
      <div className="modal-body">
        <p>Scan My Library for pairs with the same DOI, title, creators and publication year. Conflicting fields require manual review.</p>
        {waiting && <p role="status">Checking records and attachments…</p>}
        {preview && !progress && <>
          <p role="status">{total} eligible {total === 1 ? 'pair' : 'pairs'}. {preview.skipped.length} DOI {preview.skipped.length === 1 ? 'group needs' : 'groups need'} review.</p>
          <PairList entries={preview.eligible} label="Eligible pairs" />
          <PairList entries={preview.skipped} label="Manual review" />
          {total > 0 && <p>Each merge moves the second record to Trash and combines identical attachments. Restoring a record from Trash cannot undo the whole merge.</p>}
        </>}
        {progress && <>
          <p role="status">{progress.merged} merged · {progress.skipped.length} skipped{remaining > 0 && ` · ${remaining} ${error ? 'unconfirmed' : 'remaining'}`}</p>
          <PairList entries={progress.skipped} label="Skipped during merge" />
        </>}
        {error && <p role="alert">{error}</p>}
      </div>
      <div className="modal-footer justify-content-end">
        {applying ? <Button className="btn-default" onClick={() => { stop.current = true; }}>Stop after this pair</Button> : <>
          <Button className="btn-default" onClick={close}>Back to Settings</Button>
          {(progress || error) && <Button className="btn-secondary" onClick={() => setScan(scan + 1)}>Scan again</Button>}
          {total > 0 && !progress && <Button className="btn-secondary" onClick={apply}>
            Merge {total} {total === 1 ? 'pair' : 'pairs'}
          </Button>}
        </>}
      </div>
    </FocusTrap>
  </Modal>;
}

export default function DuplicateDialog() {
  const open = useSelector(state => state.modal.id === REVIEW_DUPLICATES);
  return open && <DuplicateReview />;
}
