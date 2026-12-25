import { render } from 'preact';
import sqliteWasmUrl from '@sqlite.org/sqlite-wasm/sqlite3.wasm?url';
import './styles/index.css';
import { App } from './app';
import { ErrorBoundary } from './components/ErrorBoundary';
import { installGlobalDiagnostics } from './engine/diagnostics';
import { installChromeInsets } from './engine/safeArea';

installGlobalDiagnostics();
installChromeInsets();

// First visit only: the wasm is otherwise discovered last (app -> window lock -> storage worker), so
// download it into the HTTP cache alongside that chain. Later launches read it from the precache.
if (
  import.meta.env.PROD &&
  'serviceWorker' in navigator &&
  !navigator.serviceWorker.controller &&
  typeof navigator.storage?.getDirectory === 'function'
) {
  void fetch(sqliteWasmUrl)
    .then((resp) => resp.arrayBuffer())
    .catch(() => undefined);
}

render(
  <ErrorBoundary>
    <App />
  </ErrorBoundary>,
  document.getElementById('app')!
);
