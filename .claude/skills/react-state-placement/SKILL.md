---
name: react-state-placement
description: Use when writing or reviewing React components in SubletNU that use useState or useEffect, sync local state from props, or trigger the react-hooks/set-state-in-effect lint.
---

# React state placement

**Default: setState belongs in the event handler that caused it**, not in a `useEffect`.
`onClick`, `onChange`, `onSubmit` — call setState directly, synchronously, in the handler.
You already know the exact moment the change happened; an Effect adds a delay and a second
render pass for no reason.

**Effects are for reacting to something arriving from outside this component's own
handlers** — a prop that changed because a parent re-rendered, browser back/forward
navigation, a subscription, a DOM/browser API. Even then, calling setState synchronously
inside the Effect body to sync/derive local state from a prop is the
`react-hooks/set-state-in-effect` antipattern: React commits the stale render first, paints
it, _then_ the Effect fires and schedules a second render.

**When you genuinely need to adjust state because a prop changed** (fallback, not first
choice — see below), compare against a stored previous-prop value _during the render body
itself_, not in an Effect:

```jsx
const [prevValue, setPrevValue] = useState(propValue);
const [localValue, setLocalValue] = useState(propValue);
if (propValue !== prevValue) {
  setPrevValue(propValue);
  setLocalValue(propValue);
}
```

This is sanctioned specifically because of _when_ it runs: React bails out and re-renders
immediately, before committing to the DOM or running Effects, so nothing paints the stale
value and there's no second render pass. (`browse-filters-client.tsx`'s price-slider sync —
09/26 fix — is the worked example: `filters.minPrice`/`maxPrice` change via URL/back-forward
nav, which has no local handler to hook into.)

**Before reaching for either pattern, check whether you need separate state at all** — often
the value can just be calculated fresh every render. Keeping separate state is justified when
it's a genuine editable draft (user actively typing/dragging a local value before committing
it elsewhere), not when it's purely derived from a prop with no independent interaction.

Source: [react.dev — You Might Not Need an Effect](https://react.dev/learn/you-might-not-need-an-effect)
