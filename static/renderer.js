(function(root) {
  const escapeHTML = value => String(value).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  function highlighted(code, language = 'ruby') {
    const known = hljs.getLanguage(language) ? language : 'plaintext';
    return hljs.highlight(code, {language: known, ignoreIllegals: true}).value;
  }
  function codeLanguage(lang, explicitCode) {
    const language = ((lang || '').trim().split(/\s/)[0] || (explicitCode ? 'plaintext' : 'ruby')).toLowerCase();
    return explicitCode && !hljs.getLanguage(language) ? 'plaintext' : language;
  }
  function markdownRenderer(explicitCode) {
    const renderer = new marked.Renderer();
    renderer.code = ({text, lang}) => {
      const language = codeLanguage(lang, explicitCode);
      return `<div class="code-language">${escapeHTML(language)}</div><pre><code class="hljs language-${escapeHTML(language)}">${highlighted(text, language)}</code></pre>`;
    };
    renderer.codespan = ({text}) => `<code class="hljs inline-code">${highlighted(text, explicitCode ? 'plaintext' : 'ruby')}</code>`;
    return renderer;
  }
  const renderer = markdownRenderer(false);
  const explicitRenderer = markdownRenderer(true);
  function markdown(text, explicitCode = false) {
    return marked.parse(String(text), {renderer: explicitCode ? explicitRenderer : renderer, gfm:true, breaks:false});
  }
  function sanitize(html) {
    const fragment = DOMPurify.sanitize(html, {
      RETURN_DOM_FRAGMENT:true,
      ALLOWED_TAGS:['a','abbr','b','blockquote','br','caption','code','col','colgroup','dd','del','details','div','dl','dt','em','figcaption','figure','h1','h2','h3','h4','h5','h6','hr','i','img','audio','source','kbd','li','mark','ol','p','pre','s','small','span','strong','sub','summary','sup','table','tbody','td','th','thead','tr','u','ul'],
      ALLOWED_ATTR:['class','href','src','alt','title','controls','type','colspan','rowspan','start','open'],
      ALLOW_DATA_ATTR:false,
      ALLOW_ARIA_ATTR:false
    });
    fragment.querySelectorAll('img,audio,source').forEach(el => {
      const src = el.getAttribute('src') || '';
      if (!/^data:(?:image\/(?:png|jpeg|gif|webp)|audio\/(?:mpeg|mp3|ogg|wav|webm|mp4));base64,[a-z0-9+/=\s]+$/i.test(src)) el.remove();
      else if (el.tagName === 'AUDIO') { el.setAttribute('controls',''); el.setAttribute('preload','none'); }
    });
    fragment.querySelectorAll('a').forEach(el => {
      const href = el.getAttribute('href') || '';
      if (!/^(https?:\/\/|mailto:|#)/i.test(href)) el.removeAttribute('href');
      el.setAttribute('rel','noopener noreferrer'); el.setAttribute('target','_blank');
    });
    return fragment;
  }
  function renderText(text, format, {explicitCode = false} = {}) {
    const fragment = sanitize(format === 'html' ? String(text) : markdown(text, explicitCode));
    if (format === 'html') {
      fragment.querySelectorAll('pre').forEach(pre => {
        let code = pre.querySelector('code');
        if (!code) { code = document.createElement('code'); code.textContent = pre.textContent; pre.replaceChildren(code); }
        const language = codeLanguage([...code.classList].find(c => c.startsWith('language-'))?.slice(9), explicitCode);
        code.innerHTML = highlighted(code.textContent, language); code.classList.add('hljs');
      });
    }
    return fragment;
  }
  root.CardRenderer = {escapeHTML, highlighted, markdown, sanitize, renderText};
})(globalThis);
