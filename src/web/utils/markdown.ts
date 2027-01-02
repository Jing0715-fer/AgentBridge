import DOMPurify from 'dompurify';
import hljs from 'highlight.js/lib/core';
import bash from 'highlight.js/lib/languages/bash';
import css from 'highlight.js/lib/languages/css';
import diff from 'highlight.js/lib/languages/diff';
import javascript from 'highlight.js/lib/languages/javascript';
import json from 'highlight.js/lib/languages/json';
import markdown from 'highlight.js/lib/languages/markdown';
import powershell from 'highlight.js/lib/languages/powershell';
import python from 'highlight.js/lib/languages/python';
import sql from 'highlight.js/lib/languages/sql';
import typescript from 'highlight.js/lib/languages/typescript';
import xml from 'highlight.js/lib/languages/xml';
import { Marked } from 'marked';

hljs.registerLanguage('javascript', javascript);
hljs.registerLanguage('js', javascript);
hljs.registerLanguage('typescript', typescript);
hljs.registerLanguage('ts', typescript);
hljs.registerLanguage('tsx', typescript);
hljs.registerLanguage('jsx', javascript);
hljs.registerLanguage('json', json);
hljs.registerLanguage('html', xml);
hljs.registerLanguage('xml', xml);
hljs.registerLanguage('css', css);
hljs.registerLanguage('bash', bash);
hljs.registerLanguage('sh', bash);
hljs.registerLanguage('powershell', powershell);
hljs.registerLanguage('ps1', powershell);
hljs.registerLanguage('python', python);
hljs.registerLanguage('py', python);
hljs.registerLanguage('sql', sql);
hljs.registerLanguage('diff', diff);
hljs.registerLanguage('markdown', markdown);
hljs.registerLanguage('md', markdown);

const markedInstance = new Marked({
  gfm: true,
  breaks: true,
});

export interface ExtractedCodeBlock {
  index: number;
  lang: string;
  code: string;
  isHtml: boolean;
}

export function extractCodeBlocks(rawText: string): ExtractedCodeBlock[] {
  const blocks: ExtractedCodeBlock[] = [];
  const re = /(`{3,})([a-zA-Z0-9_-]*)\r?\n([\s\S]*?)\r?\n\1/g;
  let m: RegExpExecArray | null;
  let idx = 0;
  while ((m = re.exec(String(rawText || ''))) !== null) {
    const lang = (m[2] || '').toLowerCase();
    const code = m[3] || '';
    const isHtml = lang === 'html' || lang === 'htm' || /^\s*(?:<!doctype\s+html|<html[\s>])/i.test(code);
    blocks.push({ index: idx++, lang: lang || 'text', code, isHtml });
  }
  return blocks;
}

/**
 * Safely renders full GFM Markdown with highlight.js syntax highlighting,
 * @mention pills (excluding email addresses!), and strict DOMPurify sanitization.
 */
export function renderSafeMarkdown(rawText: string): string {
  const renderer = new markedInstance.Renderer();
  renderer.code = ({ text, lang }) => {
    const cleanLang = (lang || '').trim().toLowerCase().split(/\s+/)[0] || '';
    let highlighted: string;
    try {
      if (cleanLang && hljs.getLanguage(cleanLang)) {
        highlighted = hljs.highlight(text, { language: cleanLang }).value;
      } else {
        highlighted = hljs.highlightAuto(text).value;
      }
    } catch {
      highlighted = text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    }
    const label = cleanLang || 'text';
    const safeLabel = label.replace(/"/g, '&quot;');
    return `<div class="code-block" data-lang="${safeLabel}"><div class="code-block-header"><span class="code-block-lang">${safeLabel}</span><button type="button" class="code-copy-btn" data-copy-code="1" aria-label="复制代码">复制</button></div><pre data-lang="${safeLabel}"><code class="hljs language-${safeLabel}">${highlighted}</code></pre></div>`;
  };

  renderer.link = ({ href, title, text }) => {
    const safeHref = /^https?:\/\//i.test(String(href || '')) ? href : '#';
    const titleAttr = title ? ` title="${title.replace(/"/g, '&quot;')}"` : '';
    return `<a href="${safeHref}" target="_blank" rel="noopener noreferrer"${titleAttr}>${text}</a>`;
  };

  const parsedHtml = markedInstance.parse(String(rawText || ''), { renderer }) as string;

  // Highlight @mentions ONLY inside text segments (outside HTML tags & <code>/<pre>), ignoring email addresses!
  const withMentions = parsedHtml.replace(/(<pre[\s\S]*?<\/pre>|<code[\s\S]*?<\/code>|<[^>]+>)|([^<]+)/gi, (match, tag, text) => {
    if (tag) return tag;
    return String(text).replace(/(^|[\s([{\u4e00-\u9fa5，。！？：；、])@([a-zA-Z0-9_-]{2,24})\b/g, '$1<span class="mention-chip">@$2</span>');
  });

  return DOMPurify.sanitize(withMentions, {
    ADD_ATTR: ['target', 'rel', 'data-lang', 'data-copy-code', 'type', 'aria-label'],
    FORBID_TAGS: ['script', 'style', 'iframe', 'object', 'embed', 'form'],
    FORBID_ATTR: ['onerror', 'onload', 'onclick', 'onmouseover'],
  });
}

export function formatBytes(bytes: number): string {
  const n = Math.max(0, Number(bytes) || 0);
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

export function formatTimeShort(iso?: string | null): string {
  if (!iso) return '';
  try {
    return new Date(iso).toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' });
  } catch {
    return '';
  }
}
