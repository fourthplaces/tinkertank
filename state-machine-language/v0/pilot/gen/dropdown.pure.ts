import { defineDropdownPure } from './dropdown.gen.ts';

export const dropdownPure = defineDropdownPure({
  closed: {
    triggerClicked: (_s, ev, next) => next.open({ itemCount: ev.itemCount }),
  },
  open: {
    arrowMoved: (s, ev) => {
      if (s.itemCount === 0) {
        s.highlighted = 0;
        return;
      }
      const raw = (s.highlighted + ev.delta) % s.itemCount;
      s.highlighted = raw < 0 ? raw + s.itemCount : raw;
    },
  },
  'open.browsing': {
    charTyped: (_s, ev, next) => next.typing({ query: ev.ch }),
  },
  'open.typing': {
    charTyped: (s, ev, next) => next.typing({ query: s.query + ev.ch }),
  },
  views: {
    ui: (menu) => ({
      open: menu.state !== 'closed',
      highlighted: menu.state === 'closed' ? -1 : menu.highlighted,
      query: menu.state === 'open.typing' ? menu.query : '',
    }),
  },
  properties: {
    'dismissed always closes the dropdown': (_b, after, ev) =>
      ev.type !== 'dismissed' || after.menu.state === 'closed',
    'highlighted index always stays within itemCount when open': (_b, after) =>
      after.menu.state === 'closed' ||
      after.menu.itemCount === 0 ||
      after.menu.highlighted < after.menu.itemCount,
  },
});
