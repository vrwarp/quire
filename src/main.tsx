import { render } from 'preact';
import './styles/index.css';
import { App } from './app';
import { ErrorBoundary } from './components/ErrorBoundary';
import { installGlobalDiagnostics } from './engine/diagnostics';
import { installChromeInsets } from './engine/safeArea';

installGlobalDiagnostics();
installChromeInsets();

render(
  <ErrorBoundary>
    <App />
  </ErrorBoundary>,
  document.getElementById('app')!
);
