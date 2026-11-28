import assert from 'node:assert/strict';
import { it } from 'node:test';

import {
  captureSshReviewFocus,
  sshReviewFocusTarget,
  sshReviewOwnsEscape,
} from '../src/fleet/ssh-destination-focus.js';

const ready = {
  current: true,
  focus: 'vacant',
  dialog: 'none',
  openerAvailable: true,
} as const;

it('returns to the exact opener once the review closes or the refreshed list still offers it', () => {
  assert.equal(sshReviewFocusTarget(ready), 'opener');
});

it('focuses the stable card if a refreshed or read-only list removed or disabled the opener', () => {
  assert.equal(sshReviewFocusTarget({ ...ready, openerAvailable: false }), 'card');
  assert.equal(sshReviewFocusTarget({ ...ready, focus: 'opener', openerAvailable: false }), 'card');
});

it('waits for the confirmation or its second-factor dialog to leave, even with no current focus', () => {
  assert.equal(sshReviewFocusTarget({ ...ready, dialog: 'owned' }), 'wait');
  assert.equal(sshReviewFocusTarget({ ...ready, focus: 'owned', dialog: 'owned' }), 'wait');
  assert.equal(sshReviewFocusTarget(ready), 'opener');
});

it('relinquishes focus to another modal or to where the user moved', () => {
  assert.equal(sshReviewFocusTarget({ ...ready, dialog: 'other' }), 'leave');
  assert.equal(sshReviewFocusTarget({ ...ready, focus: 'other' }), 'leave');
});

it('never restores after the drawer, server or session changes, or after the tab loses focus', () => {
  assert.equal(sshReviewFocusTarget({ ...ready, current: false }), 'leave');
  assert.equal(sshReviewFocusTarget({ ...ready, current: false, dialog: 'owned' }), 'leave');
});

it('lets Escape close the focused SSH confirmation without dismissing the drawer beneath it', () => {
  function withFocusIn(marker: string) {
    return {
      activeElement: {
        closest: () => ({ querySelector: (selector: string) => (selector === marker ? {} : null) }),
      },
    } as unknown as Document;
  }
  assert.equal(sshReviewOwnsEscape(withFocusIn('[data-ssh-review]')), true);
  assert.equal(sshReviewOwnsEscape(withFocusIn('[data-another-confirm]')), false);
});

function renderedCard() {
  // Node has no DOM. Drive the real focus ticket with a frame queue and report actual focus calls.
  const focused: string[] = [];
  let frame: (() => void) | undefined;
  let changed: (() => void) | undefined;
  const view = Object.assign(new EventTarget(), {
    requestAnimationFrame(callback: () => void) {
      frame = callback;
      return 1;
    },
    cancelAnimationFrame() {
      frame = undefined;
    },
  });
  const node = (name: string) => ({
    isConnected: true,
    closest: (): object | null => null,
    checkVisibility: () => true,
    attributes: new Map<string, string>(),
    getAttribute(attribute: string) {
      return this.attributes.get(attribute) ?? null;
    },
    focus: () => {
      focused.push(name);
    },
  });
  const body = node('body');
  const doc = Object.assign(new EventTarget(), {
    activeElement: body,
    body,
    defaultView: view,
    hasFocus: () => true,
    querySelectorAll: () => [drawer],
  });
  const card = {
    ...node('card'),
    contains: (other: object) => buttons.some((button) => button === other && button.isConnected),
    querySelectorAll: () => buttons.filter((button) => button.isConnected),
  };
  const drawer = { ...node('drawer'), contains: (other: object) => other === card };
  const opener = {
    ...node('opener'),
    ownerDocument: doc,
    closest: (selector: string) =>
      selector.startsWith('[role=') ? drawer : selector === '[data-ssh-review-card]' ? card : null,
    disabled: false,
  };
  const buttons = [opener];
  const identity = 'server-1:credential-1:ssh:approve';
  opener.attributes.set('data-ssh-review-action', identity);
  const addButton = (name: string, key = identity) => {
    const button = { ...opener, ...node(name), closest: opener.closest };
    button.attributes.set('data-ssh-review-action', key);
    buttons.push(button);
    return button;
  };
  const observer = class {
    constructor(private readonly callback: () => void) {}
    observe() {
      changed = this.callback;
    }
    disconnect() {
      changed = undefined;
    }
  };
  Object.assign(view, { MutationObserver: observer });
  const ticket = captureSshReviewFocus(opener as unknown as HTMLButtonElement);
  const restore = (isCurrent = () => true) => {
    ticket.restore(card as unknown as HTMLElement, isCurrent);
  };
  const commit = () => frame?.();
  const setSettling = (settling: boolean) => {
    if (settling) card.attributes.set('data-ssh-review-settling', '');
    else card.attributes.delete('data-ssh-review-settling');
    changed?.();
  };
  return { focused, doc, body, opener, addButton, restore, commit, setSettling };
}

it('the focus ticket uses the captured button even when focus was already on body at open', () => {
  const ui = renderedCard();
  ui.restore();
  ui.commit();
  assert.deepEqual(ui.focused, ['opener']);
});

it('the focus ticket resolves the fallback against the committed list, not the old button', () => {
  const ui = renderedCard();
  ui.restore();
  ui.opener.isConnected = false;
  ui.commit();
  assert.deepEqual(ui.focused, ['card']);
});

it('restores to a replacement of the same action, not to a different credential or action', () => {
  const ui = renderedCard();
  ui.restore();
  ui.opener.isConnected = false;
  ui.addButton('wrong credential', 'server-1:credential-2:ssh:approve');
  ui.addButton('wrong action', 'server-1:credential-1:ssh:revoke');
  ui.addButton('wrong server', 'server-2:credential-1:ssh:approve');
  ui.addButton('wrong purpose', 'server-1:credential-1:other:approve');
  ui.addButton('same action after refresh');
  ui.commit();
  assert.deepEqual(ui.focused, ['same action after refresh']);
});

it('waits until the replacement button is available, rather than falling back while refreshing', () => {
  const ui = renderedCard();
  ui.setSettling(true);
  ui.restore();
  ui.opener.isConnected = false;
  const next = ui.addButton('ready');
  next.attributes.set('aria-disabled', 'true');
  ui.commit();
  assert.deepEqual(ui.focused, []);
  next.attributes.set('aria-disabled', 'false');
  ui.setSettling(false);
  assert.deepEqual(ui.focused, ['ready']);
});

it('only falls back if no unique enabled action remains when the list settles', () => {
  const ui = renderedCard();
  ui.setSettling(true);
  ui.restore();
  ui.opener.isConnected = false;
  ui.commit();
  assert.deepEqual(ui.focused, []);
  ui.addButton('duplicate 1');
  ui.addButton('duplicate 2');
  ui.setSettling(false);
  assert.deepEqual(ui.focused, ['card']);
});

it('does not restore after the user moves focus while the replacement is settling', () => {
  const ui = renderedCard();
  ui.setSettling(true);
  ui.opener.attributes.set('aria-disabled', 'true');
  ui.restore();
  ui.commit();
  ui.doc.activeElement = { ...ui.body };
  ui.doc.dispatchEvent(new Event('focusin'));
  ui.doc.activeElement = ui.body;
  ui.opener.attributes.set('aria-disabled', 'false');
  ui.setSettling(false);
  assert.deepEqual(ui.focused, []);
});

it('the focus ticket never grabs focus back after another control got it and was removed', () => {
  const ui = renderedCard();
  ui.doc.activeElement = { ...ui.body };
  ui.doc.dispatchEvent(new Event('focusin'));
  ui.doc.activeElement = ui.body;
  ui.restore();
  ui.commit();
  assert.deepEqual(ui.focused, []);
});
