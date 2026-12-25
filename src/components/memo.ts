import { Component, createElement, type FunctionComponent } from 'preact';

function sameProps(a: object, b: object): boolean {
  const prev = a as Record<string, unknown>;
  const next = b as Record<string, unknown>;
  const keys = Object.keys(prev);
  return (
    keys.length === Object.keys(next).length &&
    keys.every((k) => k in next && Object.is(prev[k], next[k]))
  );
}

/**
 * Skips a component's re-render while its props are shallowly equal.
 *
 * Not `memo` from preact/compat: importing compat installs hooks that run for every vnode in the
 * app and rewrite `onChange`, `onFocus` and `onBlur` handlers.
 */
export function memo<P extends object>(Inner: FunctionComponent<P>): FunctionComponent<P> {
  class Memo extends Component<P> {
    shouldComponentUpdate(next: Readonly<P>): boolean {
      return !sameProps(this.props, next);
    }
    render() {
      return createElement(Inner as FunctionComponent<object>, this.props);
    }
  }
  return Memo as unknown as FunctionComponent<P>;
}
