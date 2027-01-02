import { render } from 'preact';
import './styles/index.css';
import { App } from './app';
import { ErrorBoundary } from './components/ErrorBoundary';
import { installGlobalDiagnostics } from './engine/diagnostics';
import { inputTraceRecorder } from './engine/inputRecorder';
import { captureInstallPrompt } from './engine/installPrompt';
import { installChromeInsets } from './engine/safeArea';

installGlobalDiagnostics();
inputTraceRecorder.startLaunchWatch();
installChromeInsets();
captureInstallPrompt();

// A file dropped anywhere except on a page would make the browser open it in place of the app,
// ending an audio recording and dropping queued saves. Page drop targets have already claimed
// the event by the time it bubbles up here.
for (const type of ['dragover', 'drop'] as const) {
  window.addEventListener(type, (e) => {
    if (e.defaultPrevented || !e.dataTransfer?.types.includes('Files')) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'none';
  });
}

render(
  <ErrorBoundary>
    <App />
  </ErrorBoundary>,
  document.getElementById('app')!
);
