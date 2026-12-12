import assert from 'node:assert/strict';
import test from 'node:test';
import { MantineProvider } from '@mantine/core';
import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { McpToolGrant } from '../../packages/contracts/mcp';
import { McpRevisionTools, McpToolSelection } from '../../apps/desktop/renderer/agents/mcp-catalog-editor';
import { mcpMessages } from '../../apps/desktop/renderer/agents/mcp-messages';
import { InterfaceLocaleProvider } from '../../apps/desktop/renderer/locale-provider';

const endpoint = 'http://127.0.0.1:8123/mcp';
const reading = { id: 'read-id', endpoint, name: 'read_status', effect: 'read', status: 'enabled' } satisfies McpToolGrant;
const writing = { id: 'write-id', endpoint, name: 'remove_record', effect: 'write', destructive: true,
  status: 'enabled' } satisfies McpToolGrant;

function renderWithProviders(child: ReactNode): string {
  const localized = createElement(InterfaceLocaleProvider, { children: child });
  return renderToStaticMarkup(createElement(MantineProvider, { env: 'test', children: localized }));
}

test('agent tools retain the read selector and identify a destructive write permission', () => {
  const tools = [reading, writing];
  const catalog = { tools, status: 'ready' as const, refresh: async () => {},
    remember: () => {}, invalidate: () => {} };
  const markup = renderWithProviders(createElement(McpToolSelection, {
    catalog, selected: [writing.id], disabled: false, onChange: () => {},
  }));
  assert.match(markup, /read_status<\/label>/);
  assert.match(markup, /Чтение · http:\/\/127\.0\.0\.1/);
  assert.match(markup, /remove_record · Запись<\/label>/);
  assert.match(markup, /Может удалить данные/);
});

test('a published revision shows only the tools and effects it pinned', () => {
  const markup = renderWithProviders(createElement(McpRevisionTools, { ids: [writing.id], tools: [reading, writing] }));
  assert.match(markup, /remove_record/);
  assert.match(markup, /data-mcp-effect="write">Запись<\/span>/);
  assert.match(markup, /Может удалить данные/);
  assert.doesNotMatch(markup, /read_status/);
});

test('the read and write grant wording distinguishes the remote effect in both locales', () => {
  for (const labels of Object.values(mcpMessages)) {
    assert.notEqual(labels.trustWrite, labels.trust);
    assert.notEqual(labels.confirmWrite, labels.confirmTrust);
    assert.notEqual(labels.effects.write, labels.effects.read);
    assert.match(labels.trustWriteScope, /обычных чатах|regular chats/);
    assert.match(labels.destructiveHint, /удалить данные|delete data/);
  }
});
