(function () {
  try {
    var mode = localStorage.getItem('quire-theme-mode') || 'system';
    var dark =
      mode === 'dark' ||
      (mode !== 'light' &&
        window.matchMedia &&
        window.matchMedia('(prefers-color-scheme: dark)').matches);
    var resolved = dark ? 'dark' : 'light';
    document.documentElement.dataset.theme = resolved;
    document.documentElement.style.colorScheme = resolved;
    var meta = document.getElementById('meta-theme-color');
    if (meta) meta.setAttribute('content', dark ? '#121418' : '#ebe6dc');
  } catch (e) {
    // Ignore restricted storage contexts
  }
})();

// Boot recovery: if the app bundle fails to load (connection drop on a first launch, or a cached
// page pointing at chunks from an older deploy) the page stays blank, and an installed app has no
// browser reload button. Reload once, then offer a button. This file must work without the bundle.
(function () {
  var RETRY_KEY = 'quire-boot-retry-at';
  window.addEventListener(
    'error',
    function (event) {
      var target = event.target;
      if (!target || target.tagName !== 'SCRIPT' || target.type !== 'module') return;
      var retried;
      try {
        retried = Date.now() - Number(sessionStorage.getItem(RETRY_KEY)) < 60000;
        if (!retried) sessionStorage.setItem(RETRY_KEY, String(Date.now()));
      } catch (e) {
        // Without storage a reload could loop forever, so go straight to the button
        retried = true;
      }
      if (!retried) {
        window.location.reload();
        return;
      }
      var root = document.getElementById('app');
      if (!root || root.firstChild) return;
      var button = document.createElement('button');
      button.type = 'button';
      button.textContent = 'Quire could not load. Check your connection, then tap to try again.';
      button.style.cssText = 'display:block;margin:30vh auto 0;padding:16px;max-width:80%;font-size:16px';
      button.onclick = function () {
        window.location.reload();
      };
      root.appendChild(button);
    },
    true
  );
})();
