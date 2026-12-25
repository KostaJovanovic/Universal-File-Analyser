/* Analyser - small helpers the photo, video and audio renderers share. */

import { el, asciiBar, wireInfoToggle, type ElChild } from '../core/util.js';

// iPhone / iPad, including the iPads that call themselves a Mac.
export const IS_IOS = /iPad|iPhone|iPod/.test(navigator.userAgent || '') ||
  (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

export function gcd(a: number, b: number): number { return b ? gcd(b, a % b) : a; }

export function aspectRatio(w?: number, h?: number) {
  if (!w || !h) return '-';
  const d = gcd(w, h);
  return `${w / d}:${h / d}  (${(w / h).toFixed(4)})`;
}

// One part of an Advanced card. The card itself is the only disclosure, so a part is
// a FLAT labelled block: a sub-heading, a [?] when there is help, and a body to fill.
export function advPanel(title: ElChild | ElChild[], helpHtml?: string) {
  const det = el('div', { class: 'anr-adv-part' });
  const head = el('div', { class: 'anr-adv-parthead' }, title);
  const body = el('div');
  if (helpHtml) {
    head.appendChild(document.createTextNode(' '));
    const btn = el('button', { type: 'button', class: 'anr-info-btn', title: 'Info' }, '[?]');
    const panel = el('div', { class: 'anr-info-panel is-hidden', html: helpHtml });
    wireInfoToggle(btn, panel);
    head.appendChild(btn);
    body.appendChild(panel);
  }
  det.appendChild(head);
  det.appendChild(body);
  return { det, body };
}

// An ASCII progress bar with a caption under it. `hidden` starts it out of sight,
// for a bar that waits on a button; show it with wrap.style.display = ''.
export function progressBlock(text: string, hidden = false) {
  const bar = asciiBar({ fit: true });
  const label = el('div', { class: 'anr-progress-label' }, text);
  const wrap = el('div', { class: 'anr-progress', style: hidden ? 'display:none;' : '' }, [bar, label]);
  return { bar, label, wrap };
}
