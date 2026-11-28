export type ReviewFocus = 'vacant' | 'owned' | 'opener' | 'other';
export type ReviewDialog = 'none' | 'owned' | 'other';

interface FocusState {
  current: boolean;
  focus: ReviewFocus;
  dialog: ReviewDialog;
  openerAvailable: boolean;
  settling?: boolean;
}

export function sshReviewFocusTarget({
  current,
  focus,
  dialog,
  openerAvailable,
  settling = false,
}: FocusState): 'opener' | 'card' | 'wait' | 'leave' {
  if (!current || focus === 'other' || dialog === 'other') return 'leave';
  if (dialog === 'owned' || settling) return 'wait';
  return openerAvailable ? 'opener' : 'card';
}

const MODAL = '[role="dialog"][aria-modal="true"]';
const SSH_REVIEW_MODAL = '[data-ssh-review]';
const STEP_UP_MODAL = '[data-step-up-dialog]';
const REVIEW_ACTION = 'data-ssh-review-action';
const REVIEW_SETTLING = 'data-ssh-review-settling';

export function sshReviewOwnsEscape(doc: Document): boolean {
  return Boolean(doc.activeElement?.closest(MODAL)?.querySelector(SSH_REVIEW_MODAL));
}

function visible(element: Element): boolean {
  return (
    element.isConnected &&
    !element.closest('[inert], [aria-hidden="true"]') &&
    element.checkVisibility({ visibilityProperty: true })
  );
}

/**
 * A single confirmation's focus lifecycle, independent of its permission to write.
 */
export interface SshReviewFocus {
  restore: (card: HTMLElement, isCurrent: () => boolean) => void;
  cancel: () => void;
}

/**
 * Capture the action, not the active element after Mantine commits its portal. Keep its identity
 * if a refresh replaces the button, but give up if the user moves elsewhere.
 */
export function captureSshReviewFocus(opener: HTMLButtonElement): SshReviewFocus {
  const controller = new AbortController();
  const doc = opener.ownerDocument;
  const view = doc.defaultView;
  const drawer = opener.closest(MODAL);
  const card = opener.closest<HTMLElement>('[data-ssh-review-card]');
  const action = opener.getAttribute(REVIEW_ACTION);
  let observer: MutationObserver | undefined;
  let queued = false;
  let frame: number | undefined;

  const findButton = (within: HTMLElement): HTMLButtonElement | undefined => {
    const matches = Array.from(
      within.querySelectorAll<HTMLButtonElement>(`button[${REVIEW_ACTION}]`),
    ).filter((button) => action !== null && button.getAttribute(REVIEW_ACTION) === action);
    return matches.length === 1 ? matches[0] : undefined;
  };
  const focusOf = (element: Element | null): ReviewFocus => {
    if (!element || element === doc.body || element === doc.documentElement) return 'vacant';
    if (card && findButton(card) === element) return 'opener';
    if (element.closest(MODAL)?.querySelector(`${SSH_REVIEW_MODAL}, ${STEP_UP_MODAL}`)) {
      return 'owned';
    }
    return 'other';
  };
  const focusChanged = () => {
    if (focusOf(doc.activeElement) === 'other') controller.abort();
  };
  const abandon = () => {
    controller.abort();
  };
  // Deliberate keyboard navigation cancels a deferred restoration even if it leaves focus on body.
  const keyDown = (event: KeyboardEvent) => {
    const focus = focusOf(doc.activeElement);
    if (event.key === 'Tab' && (focus === 'vacant' || focus === 'opener')) abandon();
  };
  const pointerDown = (event: PointerEvent) => {
    // The backdrop can close the confirmation without focusing anything; that is not navigation.
    if (doc.querySelector(SSH_REVIEW_MODAL)) return;
    if (event.target instanceof Element && focusOf(event.target) === 'other') abandon();
  };
  doc.addEventListener('focusin', focusChanged);
  doc.addEventListener('keydown', keyDown, true);
  doc.addEventListener('pointerdown', pointerDown, true);
  view?.addEventListener('blur', abandon);
  controller.signal.addEventListener(
    'abort',
    () => {
      doc.removeEventListener('focusin', focusChanged);
      doc.removeEventListener('keydown', keyDown, true);
      doc.removeEventListener('pointerdown', pointerDown, true);
      view?.removeEventListener('blur', abandon);
      if (frame !== undefined) view?.cancelAnimationFrame(frame);
      observer?.disconnect();
    },
    { once: true },
  );

  const restore = (currentCard: HTMLElement, isCurrent: () => boolean) => {
    if (controller.signal.aborted || queued || !view) return;
    queued = true;
    const attempt = () => {
      const others = Array.from(doc.querySelectorAll(MODAL)).filter(
        (element) => element !== drawer && visible(element),
      );
      const dialog = others.some(
        (element) =>
          !element.querySelector(SSH_REVIEW_MODAL) && !element.querySelector(STEP_UP_MODAL),
      )
        ? 'other'
        : others.length > 0
          ? 'owned'
          : 'none';
      const button = findButton(currentCard);
      const target = sshReviewFocusTarget({
        current:
          !controller.signal.aborted &&
          isCurrent() &&
          doc.hasFocus() &&
          drawer !== null &&
          currentCard === card &&
          drawer.contains(currentCard) &&
          visible(currentCard),
        focus: focusOf(doc.activeElement),
        dialog,
        settling: currentCard.getAttribute(REVIEW_SETTLING) !== null,
        openerAvailable:
          button !== undefined &&
          visible(button) &&
          !button.disabled &&
          button.getAttribute('aria-disabled') !== 'true',
      });
      if (target === 'wait') {
        // Wait for the real DOM commit: neither fading dialogs nor temporarily busy controls
        // should cause a fallback, and no timeout should race user focus or step-up.
        observer ??= new view.MutationObserver(attempt);
        observer.observe(doc.body, {
          childList: true,
          subtree: true,
          attributes: true,
          attributeFilter: ['style', 'hidden', 'aria-hidden', 'inert', REVIEW_SETTLING],
        });
        return;
      }
      abandon();
      if (target === 'opener') button?.focus({ preventScroll: true });
      else if (target === 'card') currentCard.focus();
    };
    // Let React commit the closing modal and refreshed controls before looking at their DOM.
    frame = view.requestAnimationFrame(attempt);
  };
  return { restore, cancel: abandon };
}
