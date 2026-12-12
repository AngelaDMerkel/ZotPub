import { useEffect, useState } from 'react';
import { useDispatch, useSelector, useStore } from 'react-redux';
import { Button, FocusTrap, Icon } from 'web-common/components';
import { navigate, remoteLibraryUpdate, toggleModal, triggerSelectMode } from '../../actions';
import { setModalFocusRestore } from '../../common/modal-focus-restore';
import Modal from '../ui/modal';
import { displayValue } from '../nas-item-merge/comparison';
import schema from '../nas-item-merge/web-schema.json';
import { request } from '../nas-http.js';
import { parentFieldOptions } from './parent-citation-fields';

export const PARENT_CITATION = 'NAS_PARENT_CITATION';
const url = '/api/items/parent-citation';
const types = Object.keys(schema.itemTypes).filter(type => !['attachment','note','annotation'].includes(type))
  .sort((a,b) => schema.labels.itemTypes[a].localeCompare(schema.labels.itemTypes[b]));

export function useCanCreateMetadataParent() {
  return useSelector(state => {
    const { libraryKey, itemKeys, isTrash, isMyPublications } = state.current;
    if (isTrash || isMyPublications || !itemKeys.length || state.config.isEmbedded ||
        state.config.libraries.find(library => library.key === libraryKey)?.isReadOnly) return false;
    const items = state.libraries[libraryKey]?.dataObjects;
    return itemKeys.every(key => {
      const item = items?.[key];
      return item?.itemType === 'attachment' && !item.parentItem && !item.deleted && item.linkMode !== 'embedded_image';
    });
  });
}

function useOpenMetadataParent() {
  const dispatch = useDispatch(), store = useStore();
  return element => {
    const { libraryKey, itemKeys, isMetadataReview } = store.getState().current;
    setModalFocusRestore(element);
    dispatch(toggleModal(PARENT_CITATION, true, { libraryKey, keys:[...itemKeys], prepared:isMetadataReview }));
  };
}

export function ParentCitationButton({size = 16, onKeyDown, tabIndex}) {
  const available = useCanCreateMetadataParent(), open = useOpenMetadataParent();
  return <Button icon disabled={!available} title="Create Parent from Metadata" aria-label="Create Parent from Metadata"
    aria-haspopup="dialog" onKeyDown={onKeyDown} tabIndex={tabIndex} onClick={event => open(event.currentTarget)}>
    <Icon type="16/create-metadata-parent" width={size} height={size} />
  </Button>;
}

function ParentReview({libraryKey, keys, prepared}) {
  const dispatch = useDispatch(), store = useStore();
  const [work,setWork] = useState('');
  const [review,setReview] = useState(null), [itemType,setItemType] = useState('document');
  const [choices,setChoices] = useState({}), [error,setError] = useState('');
  const [saving,setSaving] = useState(false), [attempt,setAttempt] = useState(0);
  const close = () => dispatch(toggleModal(PARENT_CITATION,false));

  useEffect(() => {
    const client = new AbortController();
    setError('');
    setReview(null);
    request(url + '/preview', 'POST', client.signal, prepared ? {keys, prepared:true} : {keys}, undefined, libraryKey).then(result => {
      if (client.signal.aborted) return;
      setWork(result.works.length === 1 ? result.works[0].id : '');
      setItemType(result.itemType);
      setChoices({});
      setReview(result);
    }).catch(err => { if (!client.signal.aborted) setError(err.message); });
    return () => client.abort();
  }, [libraryKey,keys,prepared,attempt]);

  async function create() {
    const active = store.getState().modal;
    setSaving(true);
    try {
      const {key,version} = await request(url,'POST',undefined,{token:review.token,work,itemType,choices},undefined,libraryKey);
      dispatch(remoteLibraryUpdate(libraryKey,version));
      if (store.getState().modal === active) {
        close();
        dispatch(triggerSelectMode(false));
        dispatch(navigate({items:prepared ? [] : [key], attachmentKey:null, noteKey:null,
          view:prepared ? 'item-list' : 'item-details'},false));
      }
    } catch (err) {
      setReview(null);
      setError(err.message);
    } finally { setSaving(false); }
  }

  const options = review && work ? parentFieldOptions(review.sources,itemType,schema,work) : {};
  const titleField = schema.itemTypes[itemType].titleField || 'title';
  const fields = [...new Set([titleField,'creators','date',...Object.keys(options)])].filter(field => options[field]);
  const columns = Math.max(review?.works.length > 1 ? 2 : 1,...fields.map(field=>options[field].length));
  const label = field => field === titleField ? 'Title' : field === 'creators' ?
    (options.creators?.every(option=>!option.value || option.value.every(c=>c.creatorType === 'author')) ? 'Author' : 'Creators') :
    schema.labels.fields[field] || field;

  return <Modal isOpen className={'nas-merge-desktop' + (columns > 1 ? ' merge-many' : '')}
    overlayClassName="modal-centered modal-scrollable" contentLabel="Create parent from metadata"
    onRequestClose={() => { if (!saving) close(); }}>
    <FocusTrap>
      <div className="modal-header"><h4 className="modal-title">Create parent from metadata</h4></div>
      <div className="modal-body">
        {review && <div className="merge-table-scroll" tabIndex={0} role="region" aria-label="Parent citation">
          <table className="merge-table" style={{'--merge-columns':columns}}>
            <caption className="offscreen">Choose the citation for the selected attachments</caption>
            <colgroup><col className="merge-field-column" />{Array.from({length:columns},(_,i)=><col key={i} />)}</colgroup>
            <tbody>
              {review.works.length > 1 && <tr><th scope="row"><label htmlFor="parent-citation-work">Work</label></th><td colSpan={columns}>
                <select id="parent-citation-work" value={work} style={{maxWidth:'100%'}} disabled={saving}
                  onChange={event=>{
                    const chosen = review.works.find(w=>w.id === event.target.value);
                    setWork(chosen.id); setItemType(chosen.itemType); setChoices({});
                  }}>
                  <option value="" disabled>Choose a work…</option>
                  {review.works.map(w=><option value={w.id} key={w.id}>{w.title} · {w.identifier}</option>)}
                </select>
              </td></tr>}
              {work && <tr><th scope="row"><label htmlFor="parent-citation-type">Item type</label></th><td colSpan={columns}>
                <select id="parent-citation-type" value={itemType} disabled={saving} onChange={e=>{
                  setItemType(e.target.value); setChoices({});
                }}>{types.map(type=><option key={type} value={type}>{schema.labels.itemTypes[type]}</option>)}</select>
              </td></tr>}
              {fields.map(field => <tr key={field}><th scope="row">{label(field)}</th>
                {options[field].map((option,i) => {
                  const value = option.value === null ? '—' : field === 'creators' ?
                    option.value.map(c=>c.name || [c.firstName,c.lastName].filter(Boolean).join(' ')).join(', ') : displayValue(option.value);
                  const other = option.work && option.work !== work ? review.works.find(w=>w.id === option.work) : null;
                  const source = other ? 'Other work · ' + other.title : option.source;
                  const detail = option.evidence?.map(e=>[e.label,e.key,e.origin].filter(Boolean).join(' · ')).join('\n') || source;
                  const hasChoices = options[field].length > 1;
                  return <td key={i} colSpan={i === options[field].length-1 ? columns-i : 1}>{hasChoices ?
                    <label title={detail}><input type="radio" name={'parent-' + field} checked={(choices[field] ?? 0) === i} disabled={saving}
                      aria-label={label(field) + ' · ' + value + ' · ' + source} onChange={()=>setChoices(prev=>({...prev,[field]:i}))} />
                      <span>{value}<small>{source}</small></span></label> :
                    <span title={detail}>{value}<small>{source}</small></span>}</td>;
                })}
              </tr>)}
            </tbody>
          </table>
        </div>}
        {!review && !error && <p role="status">Reading attachment metadata…</p>}
        {error && <p role="alert">{error}</p>}
      </div>
      <div className="modal-footer justify-content-end">
        <Button className="btn-default" onClick={close} disabled={saving}>Cancel</Button>
        {error ? <Button className="btn-secondary" onClick={()=>setAttempt(n=>n+1)}>Review again</Button> :
          <Button className="btn-secondary" disabled={!options[titleField] || saving} onClick={create}>
            {saving ? 'Creating…' : 'Create parent'}
          </Button>}
      </div>
    </FocusTrap>
  </Modal>;
}

export default function ParentCitationDialog() {
  const modal = useSelector(state=>state.modal);
  return modal.id === PARENT_CITATION && <ParentReview libraryKey={modal.libraryKey} keys={modal.keys} prepared={modal.prepared} />;
}
