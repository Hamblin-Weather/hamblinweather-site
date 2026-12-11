import { marked } from 'marked';
import sanitizeHtml from 'sanitize-html';

const fontSizes = { 1: '10px', 2: '13px', 3: '16px', 4: '18px', 5: '24px', 6: '32px', 7: '48px' };
const mediaStyle = 'display:block;width:100%;max-width:100%;height:auto;border-radius:12px';
const localMedia = /^\.\.\/\.\.\/blog-media\/([a-f0-9]{64}\.(?:png|jpg|gif|webp|avif|mp4|webm))$/;

function escapeAttribute(value) {
  return String(value).replace(/[&<>"']/g, (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]);
}

export function plainBody(body) {
  return body.split(/\n[ \t]*\n+/).map((paragraph) => '<p>' + escapeAttribute(paragraph).replace(/\n/g, '<br>') + '</p>').join('\n');
}

export function richBody(html, { preview = false } = {}) {
  const mediaSource = (source = '') => {
    const match = localMedia.exec(source);
    if (match) return preview ? '/media/' + match[1] : source;
    if (/^https:\/\//i.test(source)) return source;
    return /^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(source) ? '' : source;
  };
  const result = sanitizeHtml(html, {
    allowedTags: [...sanitizeHtml.defaults.allowedTags, 'img', 'video', 'iframe', 'font'],
    allowedAttributes: {
      '*': ['style'], a: ['href', 'title', 'rel', 'target'],
      img: ['src', 'alt', 'title', 'loading', 'style'],
      video: ['src', 'controls', 'playsinline', 'preload', 'style', 'title'],
      iframe: ['src', 'title', 'allow', 'allowfullscreen', 'loading', 'referrerpolicy', 'style'],
    },
    allowedSchemes: ['https', 'mailto', 'tel'],
    allowProtocolRelative: false,
    allowedIframeHostnames: ['www.youtube-nocookie.com', 'player.vimeo.com'],
    allowedStyles: {
      '*': {
        'font-size': [/^(?:10|13|16|18|24|32|48)px$/],
        'text-align': [/^(?:left|center|right)$/],
        display: [/^block$/], width: [/^100%$/], 'max-width': [/^100%$/], height: [/^auto$/],
        'border-radius': [/^12px$/], border: [/^0$/], 'aspect-ratio': [/^16\s*\/\s*9$/],
      },
    },
    transformTags: {
      b: 'strong', i: 'em', h1: 'h2',
      font: (_tag, attributes) => ({ tagName: 'span', attribs: { style: 'font-size:' + (fontSizes[attributes.size] ?? '16px') } }),
      a: (_tag, attributes) => ({ tagName: 'a', attribs: { ...attributes, rel: 'noopener noreferrer' } }),
      img: (_tag, attributes) => ({ tagName: 'img', attribs: {
        src: mediaSource(attributes.src), alt: attributes.alt ?? '', loading: 'lazy', style: mediaStyle,
      } }),
      video: (_tag, attributes) => ({ tagName: 'video', attribs: {
        src: mediaSource(attributes.src), title: attributes.title ?? 'Video', controls: '', playsinline: '', preload: 'metadata', style: mediaStyle,
      } }),
      iframe: (_tag, attributes) => ({ tagName: 'iframe', attribs: {
        ...attributes, title: attributes.title || 'Embedded video', loading: 'lazy',
        allow: 'fullscreen; picture-in-picture', allowfullscreen: '', referrerpolicy: 'strict-origin-when-cross-origin',
        style: mediaStyle + ';aspect-ratio:16/9;border:0',
      } }),
    },
    exclusiveFilter: (frame) => ['img', 'video', 'iframe'].includes(frame.tag) && !frame.attribs.src,
  }).trim();
  if (!result) return '';
  if (!/<(?:p|div|h[1-6]|ul|ol|blockquote|pre|table|figure|video|iframe)\b/i.test(result)) {
    return '<p>' + result.replace(/\r?\n/g, '<br>') + '</p>';
  }
  return result;
}

export function renderedBody(body, format = 'plain', options) {
  if (format === 'rich') return richBody(body, options);
  if (format === 'markdown') return richBody(marked.parse(body, { async: false }), options);
  return plainBody(body);
}

export function hasBodyContent(html) {
  return Boolean(sanitizeHtml(html, { allowedTags: [], allowedAttributes: {} }).replace(/\s|&nbsp;/g, ''))
    || /<(?:img|video|iframe)\b/.test(html);
}

export function videoEmbed(address, title = 'Video') {
  let url;
  try { url = new URL(address); } catch { throw new Error('Enter the full video URL.'); }
  if (url.protocol !== 'https:' || url.username || url.password) throw new Error('Use an HTTPS video URL.');
  const host = url.hostname.toLowerCase().replace(/^www\./, '');
  let source;
  if (host === 'youtu.be') source = url.pathname.slice(1).split('/')[0];
  if (['youtube.com', 'm.youtube.com', 'youtube-nocookie.com'].includes(host)) {
    source = url.searchParams.get('v') || /^\/(?:embed|shorts|live)\/([\w-]+)/.exec(url.pathname)?.[1];
  }
  if (source && /^[\w-]{11}$/.test(source)) {
    return richBody('<iframe src="https://www.youtube-nocookie.com/embed/' + source + '" title="' + escapeAttribute(title) + '"></iframe>');
  }
  if (['vimeo.com', 'player.vimeo.com'].includes(host)) {
    const id = /(?:^|\/)(\d+)(?:\/|$)/.exec(url.pathname)?.[1];
    if (id) return richBody('<iframe src="https://player.vimeo.com/video/' + id + '" title="' + escapeAttribute(title) + '"></iframe>');
  }
  if (/\.(?:mp4|webm)$/i.test(url.pathname)) return richBody('<video src="' + escapeAttribute(url.href) + '" title="' + escapeAttribute(title) + '"></video>');
  throw new Error('Use a YouTube or Vimeo video link, or a direct MP4 or WebM URL.');
}
