// Discover the optional page without opening the server's study queue.
fetch('/study', { method: 'HEAD', redirect: 'error' }).then(response => {
  if (response.ok) {
    document.getElementById('server-study-link').hidden = false;
    document.getElementById('due-link').hidden = false;
  }
}).catch(() => { /* Cram works without Server study. */ });
