import { useEffect, useMemo, useState } from 'react';
import { useDispatch, useSelector, useStore } from 'react-redux';
import deepEqual from 'fast-deep-equal';
import { mergeFieldRecords } from './merge-fields';
import schema from './web-schema.json';
import { Button, FocusTrap, Icon } from 'web-common/components';
import { navigate, remoteLibraryUpdate, toggleModal, triggerSelectMode } from '../../actions';
import { isRegularItem } from '../../common/item';
import { getItemKeysPath } from '../../common/state';
import { get } from '../../utils';
import columnProperties from '../../constants/column-properties';
import { setModalFocusRestore } from '../../common/modal-focus-restore';
import Modal from '../ui/modal';
import Comparison, { displayValue, hasValue } from './comparison';
import { selectDuplicateSet } from '../nas-duplicate-selection';
import { request } from '../nas-http.js';

export const MERGE_ITEMS = 'NAS_MERGE_ITEMS';

const canMergeSource = item => isRegularItem(item) && Object.hasOwn(schema.itemTypes, item.itemType) &&
  !item.parentItem && !item.deleted;

export function MergeButton({ size = 16, onKeyDown, tabIndex }) {
  const dispatch = useDispatch();
  const store = useStore();
  const allowed = useSelector(state => {
    const { libraryKey, isTrash, itemKeys: keys } = state.current;
    if (!(libraryKey === state.config.defaultLibraryKey || /^g[1-9]\d*$/.test(libraryKey)) || isTrash || keys.length < 2 || keys.length > 100 ||
        state.config.libraries.find(library => library.key === libraryKey)?.isReadOnly) return false;
    const items = state.libraries[libraryKey]?.dataObjects;
    return keys.every(key => canMergeSource(items?.[key]));
  });
  function openReview(event) {
    const state = store.getState();
    setModalFocusRestore(state.current.isDuplicates ? null : event.currentTarget);
    const keys = state.current.itemKeys;
    const sourceKeys = get(state, [...getItemKeysPath(state.current), 'keys'], []);
    const sortColumn = state.preferences.columns.find(column => column.sort);
    const selected = new Set(keys);
    const listed = sourceKeys.filter(key => selected.has(key));
    // A deep link can select items on pages the library has not fetched yet.
    const queryOrder = listed.length === keys.length ? undefined : {
      sort: columnProperties[sortColumn?.field]?.sortKey || 'title',
      direction: sortColumn?.sort?.toLowerCase() || 'asc',
    };
    dispatch(toggleModal(MERGE_ITEMS, true, {
      libraryKey: state.current.libraryKey, keys: queryOrder ? keys : listed, queryOrder, inDuplicates: state.current.isDuplicates,
      duplicateSet: state.current.isDuplicates ? state.current.duplicateSet || {
        anchor: keys.at(-1),
        next: { position: Math.max(0, sourceKeys.indexOf(listed[0])) },
      } : null,
    }));
  }

  return (
    <Button icon className="nas-merge-button" disabled={!allowed} title="Merge Source Records" aria-label="Merge Source Records"
      aria-keyshortcuts="M" aria-haspopup="dialog" onClick={openReview} onKeyDown={onKeyDown} tabIndex={tabIndex}>
      <Icon type={`${size}/merge-source-records`} width={size} height={size} />
    </Button>
  );
}

function fieldOptions(records, field) {
  const values = [];
  for (const record of records) {
    const value = record[field];
    if (!hasValue(value, field)) continue;
    if (!values.some(option => deepEqual(option.value, value))) values.push({ key: record.key, value });
  }
  return values;
}

function MergeReview({ libraryKey, keys, queryOrder, inDuplicates, duplicateSet, close }) {
  const dispatch = useDispatch();
  const store = useStore();
  const compact = useSelector(state => state.device.isTouchOrSmall);
  const { itemTypeFields, mappings } = useSelector(state => state.meta);
  const [records, setRecords] = useState([]);
  const [chosenKey, setKeep] = useState(null);
  const keep = chosenKey ?? records[0]?.key;
  const [choices, setChoices] = useState({});
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const [impact, setImpact] = useState(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    const params = new URLSearchParams({ itemKey: keys.join(','), limit: keys.length, ...queryOrder });
    async function load() {
      setError('');
      setRecords([]);
      setChoices({});
      try {
        const result = await request('/zapi/users/1/items?' + params, 'GET', controller.signal, undefined, undefined, libraryKey);
        const byKey = new Map(result.map(({ data }) => [data.key, data]));
        const selected = keys.map(key => byKey.get(key));
        if (!selected.every(canMergeSource)) {
          throw new Error('The selection changed. Close this dialog and select the records again.');
        }
        setRecords(queryOrder ? result.map(item => item.data) : selected);
      } catch (err) {
        if (!controller.signal.aborted) setError(err.message);
      }
    }
    load();
    return () => controller.abort();
  }, [keys, queryOrder, attempt, libraryKey]);

  const ordered = useMemo(() => [...records.filter(record => record.key === keep),
    ...records.filter(record => record.key !== keep)], [records, keep]);
  const items = useMemo(() => ordered.map(({ key, version }) => ({ key, version })), [ordered]);
  const reviewed = impact?.items === items ? impact : null;
  useEffect(() => {
    if (!items.length) return;
    const controller = new AbortController();
    request('/api/items/merge/preview', 'POST', controller.signal, {items}, undefined, libraryKey)
      .then(result => {
        if (!controller.signal.aborted) setImpact({...result,items});
      }).catch(err => {
        if (!controller.signal.aborted) {
          setError(err.message);
          setRecords([]);
        }
      });
    return () => controller.abort();
  }, [items,libraryKey]);
  const type = ordered[0]?.itemType;
  const titleField = mappings?.[type]?.title || 'title';
  const typeFields = itemTypeFields[type] || [];
  const mixed = records.some(record => record.itemType !== type);
  const projected = mixed ? mergeFieldRecords(ordered, type, schema) : ordered;
  const byKey = new Map(projected.map(record => [record.key, record]));
  const columns = records.map(record => byKey.get(record.key));
  const recordLabel = record => (mixed ? schema.labels.itemTypes[record.itemType] + ' · ' : '') + record.key;
  const fields = [
    ...typeFields.filter(f => f.field === titleField),
    { field: 'creators', localized: 'Creators' },
    ...typeFields.filter(f => f.field !== titleField),
  ];
  const rows = fields.map(field => {
    const options = fieldOptions(projected, field.field);
    const different = options.length > 1 || (options.length > 0 && projected.some(r => !hasValue(r[field.field], field.field)));
    return { ...field, options, different };
  }).filter(row => row.different);
  const conflicts = rows.filter(row => row.options.length > 1);
  function changeKeeper(key) {
    setKeep(key);
    setChoices({});
  }
  function choose(field, key) {
    setChoices(previous => ({ ...previous, [field]: key }));
  }

  function cancel() {
    if (inDuplicates) dispatch({ type: 'NAS_DUPLICATE_SELECTION', selection: duplicateSet, focus: true });
    close();
  }

  async function merge() {
    if (!reviewed) return;
    const path = window.location.pathname;
    const review = store.getState().modal;
    setSaving(true);
    setError('');
    try {
      const result = await request('/api/items/merge', 'POST', undefined, {
        items, fields: choices, reviewToken:reviewed.token,
      }, undefined, libraryKey);
      dispatch(remoteLibraryUpdate(libraryKey, result.version));
      if (store.getState().modal !== review) return;
      if (window.location.pathname !== path) {
        close();
        return;
      }
      dispatch(triggerSelectMode(false));
      close();
      if (inDuplicates) {
        dispatch({ type: 'NAS_REFRESH_DUPLICATES' });
        dispatch(selectDuplicateSet(duplicateSet.next, { advance: true }));
      } else {
        dispatch(navigate({ items: [result.key], noteKey: null, attachmentKey: null, view: 'item-details' }));
      }
    } catch (err) {
      setError(err.message);
      setRecords([]);
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal isOpen className={compact ? "modal-touch" : "nas-merge-desktop" + (keys.length > 2 ? " merge-many" : "")} overlayClassName="modal-centered modal-scrollable"
      contentLabel="Merge source records" onRequestClose={() => { if (!saving) cancel(); }}>
      <FocusTrap>
        <div className="modal-header"><h4 className="modal-title">Merge source records</h4></div>
        <div className="modal-body">
          {records.length > 0 && (compact ? <>
            <label htmlFor="merge-keep">Record to keep</label>
            <select id="merge-keep" className="form-control" value={keep} disabled={saving}
              onChange={event => changeKeeper(event.target.value)}>
              {columns.map(record => <option key={record.key} value={record.key}>
                {(record[titleField] || record.title || 'Untitled') + ' · ' + recordLabel(record)}
              </option>)}
            </select>
            {conflicts.map(({ field, localized, options }) => (
              <fieldset key={field} disabled={saving} style={{ marginTop: '1em' }}>
                <legend>{localized}</legend>
                {options.map(({ key, value }) => (
                  <label key={key} style={{ display: 'flex', alignItems: 'baseline', gap: '.5em', overflowWrap: 'anywhere' }}>
                    <input type="radio" name={field} checked={(choices[field] || options[0].key) === key}
                      onChange={() => choose(field, key)} />
                    {displayValue(value)}
                  </label>
                ))}
              </fieldset>
            ))}
          </> : <Comparison records={columns} recordLabel={recordLabel} rows={rows} titleField={titleField} keep={keep} changeKeeper={changeKeeper}
            choices={choices} choose={choose} saving={saving} />)}
          {!records.length && !error && <p role="status">Loading records…</p>}
          {reviewed?.count > 0 && <div role="status" style={{margin:'12px 14px 4px',overflowWrap:'anywhere',fontSize:13,lineHeight:1.5}}>
            {reviewed.count} duplicate {reviewed.includesLinks ? 'attachment' : 'file'}{reviewed.count === 1 ? '' : 's'} will move to Trash.
          </div>}
          {error && <p role="alert">{error}</p>}
        </div>
        <div className="modal-footer justify-content-end">
          <Button className={compact ? "btn-secondary" : "btn-default"} onClick={cancel} disabled={saving}>Cancel</Button>
          {error ? <Button className="btn-secondary" onClick={() => setAttempt(attempt + 1)}>Review again</Button> :
            <Button className="btn-secondary" disabled={!reviewed || saving} onClick={merge}>
              {saving ? 'Merging…' : 'Merge records'}
            </Button>}
        </div>
      </FocusTrap>
    </Modal>
  );
}

export default function MergeDialog() {
  const dispatch = useDispatch();
  const modal = useSelector(state => state.modal);
  return modal.id === MERGE_ITEMS && <MergeReview libraryKey={modal.libraryKey} keys={modal.keys} queryOrder={modal.queryOrder} inDuplicates={modal.inDuplicates} duplicateSet={modal.duplicateSet} close={() => dispatch(toggleModal(MERGE_ITEMS, false))} />;
}
