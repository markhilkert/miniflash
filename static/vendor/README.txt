Vendored libraries (no runtime network requests)

marked.js: Marked 17.0.5 UMD distribution, unmodified.
https://github.com/markedjs/marked/tree/v17.0.5
License: MIT (MARKED-LICENSE).

highlight.js: highlight.js 11.11.1 browser build, 192 languages, unmodified.
https://github.com/highlightjs/highlight.js/tree/11.11.1
License: BSD-3-Clause (HIGHLIGHT-LICENSE).

purify.js: DOMPurify 3.4.11 bundled library code, extracted from a locally
available VS Code distribution. Added a wrapper exposing globalThis.DOMPurify;
no sanitizer implementation changes. Includes the bundle's helper declarations.
https://github.com/cure53/DOMPurify/tree/3.4.11
License chosen: Apache-2.0 (DOMPURIFY-LICENSE includes original notice).

Local installation paths are deliberately excluded. The pinned source versions
and license texts above are sufficient to identify each dependency.

github-dark-editor.css: GitHub Dark theme from highlight.js 11.11.1.
https://raw.githubusercontent.com/highlightjs/highlight.js/11.11.1/src/styles/github-dark.css
Selectors are scoped to .draft-field. Bold and italic declarations are omitted
to align the highlighted text with the native textarea. Upstream colors are
preserved. License: HIGHLIGHT-LICENSE (BSD-3-Clause).
