import { deferDuplicateReview } from './nas-duplicate-selection';

// The main item list owns these keys. Editors, toolbars, readers and modal pickers
// have their own keyboard handling.
export function handleItemListShortcut(event, openNewItem, openIdentifier) {
  if (event.defaultPrevented || event.repeat || event.nativeEvent.isComposing ||
      event.ctrlKey || event.metaKey || event.altKey || (event.shiftKey && event.key !== '/')) return;

  const key = event.key.toUpperCase();
  if (!['/', 'N', 'I', 'M'].includes(key)) return;
  if (!event.target.matches('.items-container, .items-table, .items-table-body, .items-list, .item[data-index]') ||
      event.target.isContentEditable || !event.currentTarget.contains(event.target)) return;

  const library = event.currentTarget.closest('.library-container');
  if (!library || library.getAttribute('aria-hidden') === 'true') return;
  if (key === 'M' && deferDuplicateReview(event.currentTarget)) {
    event.preventDefault();
    return;
  }
  const controls = library.querySelectorAll(`[aria-keyshortcuts="${key}"]:not(:disabled)`);
  for (const control of controls) {
    // A compact layout can mount multiple headers. A closed menu offers its
    // commands only when its own toggle is available in the current view.
    if (control.matches('[role="menuitem"]')) {
      const toggle = control.closest('.dropdown')?.querySelector('button.item-actions-touch:enabled');
      if (!toggle?.getClientRects().length) continue;
      event.preventDefault();
      if (key === 'N') openNewItem();
      else openIdentifier();
      return;
    }

    if (!control.getClientRects().length) continue;
    event.preventDefault();
    if (control.matches('input')) control.focus();
    else control.click();
    return;
  }
}
