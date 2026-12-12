import { useEffect, useState } from 'react';
import { useDispatch, useSelector, useStore } from 'react-redux';
import { Button, FocusTrap, Icon } from 'web-common/components';
import { fetchChildItems, navigate, remoteLibraryUpdate, toggleModal, triggerSelectMode } from '../../actions';
import { isRegularItem } from '../../common/item';
import { setModalFocusRestore } from '../../common/modal-focus-restore';
import { useItemsState } from '../../hooks/use-items-state';
import Modal from '../ui/modal';
import { displayValue } from '../nas-item-merge/comparison';
import { request } from '../nas-http.js';
import { citationTitleQuery } from './citation-title';

export const PDF_CITATION = 'NAS_PDF_CITATION';
const citationURL = key => '/api/items/' + encodeURIComponent(key) + '/citation';

function storedSource(item) {
  return item?.itemType === 'attachment' && !item.deleted && item[Symbol.for('links')]?.enclosure &&
    ['imported_file', 'imported_url'].includes(item.linkMode) &&
    (/^(application\/pdf|text\/html|application\/xhtml\+xml)(?:\s*;|$)/i.test(item.contentType) ||
      /\.(?:pdf|x?html?)$/i.test(item.filename));
}

function canLookUp(item) {
  return Boolean(item?.DOI || item?.PMID || item?.PMCID || (item?.itemType === 'book' && item.ISBN) ||
    /^https?:\/\//i.test(item?.url) || /^DOI:\s*\S+/im.test(item?.extra || '') || citationTitleQuery(item));
}

export function CitationButton({ size = 16, onKeyDown, tabIndex }) {
  const dispatch = useDispatch();
  const store = useStore();
  const libraryKey = useSelector(state => state.current.libraryKey);
  const prepared = useSelector(state => state.current.isMetadataReview);
  const items = useSelector(state => state.libraries[libraryKey]?.dataObjects);
  const selectedPDF = useSelector(state => state.current.attachmentKey || state.current.itemKey);
  const parent = useSelector(state => {
    const { itemKeys, isTrash, isMyPublications } = state.current;
    if (itemKeys.length !== 1 || isTrash || isMyPublications || state.config.isEmbedded ||
        state.config.libraries.find(library => library.key === libraryKey)?.isReadOnly) return null;
    const data = state.libraries[libraryKey]?.dataObjects;
    const selected = data?.[itemKeys[0]];
    const reference = storedSource(selected) ? data?.[selected.parentItem] : selected;
    return isRegularItem(reference) && !reference.deleted ? reference : null;
  });
  const parentKey = parent?.key;
  const hasChildren = Boolean(parent?.[Symbol.for('meta')]?.numChildren || parent?.[Symbol.for('links')]?.attachment);
  const { keys, pointer, isFetched } = useItemsState(['libraries', libraryKey, 'itemsByParent', parentKey]);
  useEffect(() => {
    if (prepared || !parentKey || !hasChildren || isFetched) return;
    let active = true;
    const start = pointer || 0;
    async function loadPage() {
      const page = store.getState().libraries[libraryKey]?.itemsByParent?.[parentKey];
      if (!page?.isFetching && (page?.pointer || 0) === start) {
        await dispatch(fetchChildItems(parentKey, { start, limit: 100 }, { current: { libraryKey } }));
      }
      // Upstream handles request backoff. Retry the same page while it is
      // selected, including when a different component's request failed.
      if (active) timer = setTimeout(loadPage, 3000);
    }
    let timer = setTimeout(loadPage, 0);
    return () => { active = false; clearTimeout(timer); };
  }, [dispatch, store, libraryKey, parentKey, parent?.version, hasChildren, pointer, isFetched, prepared]);

  const files = !prepared && parentKey && isFetched ? (keys || []).map(key => items?.[key]).filter(item =>
    storedSource(item) && item.parentItem === parentKey) : [];
  const sources = !prepared && canLookUp(parent) ? [...files, {key:parent.key, title:'Reference lookup'}] : files;
  function open(event) {
    setModalFocusRestore(event.currentTarget);
    if (prepared) {
      dispatch(toggleModal(PDF_CITATION, true, { libraryKey, parentKey, prepared:true }));
      return;
    }
    const best = parent[Symbol.for('links')]?.attachment?.href;
    // API reads supply a self link; an upstream reparent may temporarily store the bare key.
    const initial = files.find(s => s.key === selectedPDF) ||
      sources.find(s => s.key === best || (best && s[Symbol.for('links')]?.self?.href === best)) || sources[0];
    dispatch(toggleModal(PDF_CITATION, true, { libraryKey, parentKey, initialKey: initial.key,
      sources: sources.map(s => ({key:s.key, name:s.filename || s.title || s.key})) }));
  }
  const disabled = prepared ? !parentKey : !sources.length || (hasChildren && !isFetched);
  return <Button icon disabled={disabled} title="Find Missing Citation Fields" aria-label="Find Missing Citation Fields"
    aria-haspopup="dialog" onKeyDown={onKeyDown} tabIndex={tabIndex} onClick={open}>
    <Icon type="16/retrieve-metadata" width={size} height={size} />
  </Button>;
}

function CitationReview({ libraryKey, parentKey, initialKey, sources:initialSources = [], prepared }) {
  const [sources, setSources] = useState(initialSources);
  const [attachmentKey, setAttachmentKey] = useState(initialKey);
  const dispatch = useDispatch();
  const store = useStore();
  const [review, setReview] = useState(null);
  const [choices, setChoices] = useState({});
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const url = prepared ? citationURL(parentKey) + '?prepared=1' +
    (attachmentKey ? '&source=' + encodeURIComponent(attachmentKey) : '') : citationURL(attachmentKey);
  const close = () => dispatch(toggleModal(PDF_CITATION, false));

  useEffect(() => {
    const controller = new AbortController();
    setReview(null);
    setError('');
    request(url, 'GET', controller.signal, undefined, undefined, libraryKey).then(result => {
      if (controller.signal.aborted) return;
      if (result.parent !== parentKey || (attachmentKey && result.key !== attachmentKey) ||
          (prepared && !result.sources?.some(source => source.key === result.key))) {
        throw new Error('This PDF has moved. Reopen the review for the selected reference.');
      }
      if (prepared) setSources(result.sources);
      setReview(result);
      const defaults = {};
      for (const [field, values] of Object.entries(result.options)) {
        const current = result.current?.[field];
        const hasValue = Array.isArray(current) ? current.length > 0 : Boolean(current);
        if (values.length === 1 && !hasValue && (field !== result.titleField || !result.title)) defaults[field] = 0;
      }
      setChoices(defaults);
    }).catch(err => { if (!controller.signal.aborted) setError(err.message); });
    return () => controller.abort();
  }, [url, libraryKey, parentKey, attachmentKey, prepared, attempt]);

  const pick = (field, index) => setChoices(previous => ({...previous,[field]:index}));
  const selected = Object.keys(choices).filter(field=>choices[field] >= 0);
  async function apply() {
    const activeModal = store.getState().modal;
    setSaving(true);
    try {
      const { version } = await request(citationURL(review.key), 'POST', undefined, {token:review.token, fields:selected, choices}, undefined, libraryKey);
      dispatch(remoteLibraryUpdate(libraryKey, version));
      const {modal,current} = store.getState();
      if (modal === activeModal) {
        close();
        if (prepared && current.isMetadataReview && current.libraryKey === libraryKey) {
          dispatch(triggerSelectMode(false));
          dispatch(navigate({items:[], attachmentKey:null, noteKey:null, view:'item-list'},false));
        }
      }
    } catch (err) {
      setReview(null);
      setError(err.message);
    } finally { setSaving(false); }
  }

  function choice(field, index, value, source, detail) {
    const label = field === review.titleField ? 'Preferred title' : review.labels[field] || field;
    return <label title={detail}>
      <input type="radio" name={'citation-' + field} checked={(choices[field] ?? -1) === index}
        disabled={saving} aria-label={label + ' · ' + source + (value ? ' · ' + value : '')}
        onChange={() => pick(field,index)} />
      <span>{value || <span className="merge-empty">—</span>}<small>{source}</small></span>
    </label>;
  }

  function candidates(field) {
    return (review.options[field] || []).map((option,index)=>{
      const source = [...new Set(option.sources.map(s=>s.label))].join(' · ');
      const detail = option.sources.map(s=>[s.label,s.key,s.origin].filter(Boolean).join(' · ')).join('\n');
      return <div key={index}>{choice(field,index,displayValue(option.value),source,detail)}</div>;
    });
  }

  const rows = review ? Object.keys(review.options).filter(f => f !== review.titleField) : [];
  function currentChoice(field) {
    const saved = review.current?.[field];
    const value = displayValue(saved ?? '');
    return choice(field,-1,value,value ? 'Current reference' : 'Keep empty',review.parent);
  }
  const canApply = review && selected.some(field =>
    field !== review.titleField || review.options[field][choices[field]].value !== review.title);
  return <Modal isOpen className="nas-merge-desktop merge-many" overlayClassName="modal-centered modal-scrollable"
    contentLabel="Review citation fields" onRequestClose={() => { if (!saving) close(); }}>
    <FocusTrap>
      <div className="modal-header"><h4 className="modal-title">Review citation fields</h4></div>
      <div className="modal-body">
        {sources.length > 1 && <table className="merge-table" style={{'--merge-columns':2}}>
          <colgroup><col className="merge-field-column" /><col /></colgroup>
          <tbody><tr><th scope="row"><label htmlFor="citation-source-pdf">Citation source</label></th><td>
            <select id="citation-source-pdf" style={{maxWidth:'100%'}} value={review?.key || attachmentKey} disabled={saving}
              onChange={event => { setReview(null); setError(''); setChoices({}); setAttachmentKey(event.target.value); }}>
              {sources.map(source => <option key={source.key} value={source.key}>
                {sources.some(other => other.key !== source.key && other.name === source.name)
                  ? source.name + ' · ' + source.key : source.name}
              </option>)}
            </select>
          </td></tr></tbody>
        </table>}
        {review && <div className="merge-table-scroll" role="region" aria-label="Citation comparison" tabIndex={0}>
          <table className="merge-table" style={{'--merge-columns':2}}>
            <caption className="offscreen">Choose the citation fields to save</caption>
            <colgroup><col className="merge-field-column" /><col /><col /></colgroup>
            <thead><tr><th scope="col">Preferred title</th>
              <th scope="col">{choice(review.titleField,-1,review.title,'Current reference',review.parent)}</th>
              <th scope="col">{candidates(review.titleField)}</th>
            </tr></thead>
            <tbody>{rows.map(field => <tr key={field}>
              <th scope="row">{review.labels[field] || field}</th><td>{currentChoice(field)}</td>
              <td>{candidates(field)}</td>
            </tr>)}</tbody>
          </table>
          {!rows.length && !review.options[review.titleField]?.length && <p>No additional or differing citation fields found.</p>}
        </div>}
        {!review && !error && <p role="status">Reading citation metadata…</p>}
        {error && <p role="alert">{error}</p>}
      </div>
      <div className="modal-footer justify-content-end">
        <Button className="btn-default" onClick={close} disabled={saving}>Cancel</Button>
        {error ? <Button className="btn-secondary" onClick={() => setAttempt(n => n + 1)}>Review again</Button> :
          <Button className="btn-secondary" disabled={saving || !canApply} onClick={apply}>{saving ? 'Saving…' : 'Save selected fields'}</Button>}
      </div>
    </FocusTrap>
  </Modal>;
}

export default function CitationDialog() {
  const modal = useSelector(state => state.modal);
  return modal.id === PDF_CITATION && <CitationReview key={modal.libraryKey + '/' + modal.parentKey}
    libraryKey={modal.libraryKey} parentKey={modal.parentKey} initialKey={modal.initialKey} sources={modal.sources} prepared={modal.prepared} />;
}
