// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AddLinkModal } from '../src/components/AddLinkModal';
import { ApiService } from '../src/services/api';
import type { LinkItem } from '../src/types';

const saved: LinkItem = {
  id: 'a', title: 'First', url: 'https://example.com/a', category: 'Reading', platform: 'article',
  tags: [], summary: { tldr: 'Summary' }, isFavorite: false, isArchived: false, readStatus: 'unread',
  createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
};
let root: Root;

function button(name: string) {
  const element = Array.from(document.querySelectorAll('button')).find(el => el.textContent === name);
  if (!element) throw new Error('Missing button ' + name);
  return element;
}

describe('add link dialog', () => {
  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    // jsdom exposes the element without the native modal lifecycle.
    Object.assign(HTMLDialogElement.prototype, { showModal: vi.fn(), close: vi.fn() });
    root = createRoot(document.body.appendChild(document.createElement('div')));
  });

  afterEach(() => {
    act(() => root.unmount());
    document.body.replaceChildren();
    Reflect.deleteProperty(HTMLDialogElement.prototype, 'showModal');
    Reflect.deleteProperty(HTMLDialogElement.prototype, 'close');
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('associates the footer with the focused form and enforces web URLs', () => {
    const onClose = vi.fn();
    act(() => root.render(<AddLinkModal isOpen onClose={onClose} onLinkAdded={vi.fn()} />));
    const url = document.querySelector<HTMLInputElement>('input[type=url]')!;
    expect(document.activeElement).toBe(url);
    expect(button('Save link').form).toBe(url.form);
    expect(url.validity.valueMissing).toBe(true);
    url.value = 'ftp://example.com';
    expect(url.validity.patternMismatch).toBe(true);
    url.value = saved.url;
    expect(url.validity.valid).toBe(true);
    for (const field of document.querySelectorAll<HTMLInputElement>('input, textarea, select')) {
      expect(field.labels?.length).toBeGreaterThan(0);
    }
    act(() => { document.querySelector('dialog')!.dispatchEvent(new Event('cancel')); });
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('isolates duplicate blocking to the single form when switching modes', () => {
    act(() => root.render(
      <AddLinkModal isOpen initialUrl={saved.url} existingLinks={[saved]} onClose={vi.fn()} onLinkAdded={vi.fn()} />
    ));
    expect(button('Already saved').disabled).toBe(true);
    act(() => button('Several links').click());
    const bulk = document.querySelector('textarea')!;
    expect(document.activeElement).toBe(bulk);
    expect(button('Save links').form).toBe(bulk.form);
    expect(button('Save links').disabled).toBe(false);
    act(() => button('One link').click());
    expect(button('Already saved').disabled).toBe(true);
    expect(document.body.textContent).not.toContain('Save a copy anyway');
  });

  it('allows a separate save for a different URL with the same normalized address', () => {
    act(() => root.render(
      <AddLinkModal isOpen initialUrl={saved.url + '/'} existingLinks={[saved]} onClose={vi.fn()} onLinkAdded={vi.fn()} />
    ));
    act(() => button('Save a copy anyway').click());
    expect(button('Save link').disabled).toBe(false);
  });

  it('skips previously saved and repeated URLs in a batch', async () => {
    const next = { ...saved, id: 'b', url: 'https://example.com/b' };
    const create = vi.spyOn(ApiService, 'createLink').mockResolvedValue(next);
    const added = vi.fn();
    act(() => root.render(
      <AddLinkModal isOpen existingLinks={[saved]} onClose={vi.fn()} onLinkAdded={added} />
    ));
    act(() => button('Several links').click());
    const field = document.querySelector('textarea')!;
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
      setter.call(field, [saved.url, next.url, next.url].join('\n'));
      field.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => { button('Save links').click(); });
    expect(create).toHaveBeenCalledExactlyOnceWith({ url: next.url, autoAiExtract: true });
    expect(added).toHaveBeenCalledExactlyOnceWith(next);
  });
});
