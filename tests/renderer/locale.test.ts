import assert from 'node:assert/strict';
import test from 'node:test';
import { chatMessages } from '../../apps/desktop/renderer/chat-messages';
import { isInterfaceLocale, readInterfaceLocale, saveInterfaceLocale } from '../../apps/desktop/renderer/locale';
import { interfaceMessages } from '../../apps/desktop/renderer/locale-messages';

const profileStorage = () => {
  const entries = new Map<string, string>();
  return {
    getItem: (key: string) => entries.get(key) ?? null,
    setItem: (key: string, value: string) => { entries.set(key, value); },
  };
};

test('locale accepts exactly the supported preference values', () => {
  for (const locale of ['ru', 'en']) assert.equal(isInterfaceLocale(locale), true);
  for (const invalid of ['RU', 'en-US', '', 'de', null, undefined, ['en']]) {
    assert.equal(isInterfaceLocale(invalid), false);
  }
});

test('language stays in its profile and survives reloading the preference', () => {
  const original = profileStorage();
  const other = profileStorage();
  assert.equal(readInterfaceLocale(original), 'ru');
  assert.equal(saveInterfaceLocale(original, 'en'), true);
  assert.equal(readInterfaceLocale(original), 'en');
  assert.equal(readInterfaceLocale(other), 'ru');
  assert.equal(saveInterfaceLocale(original, 'ru'), true);
  assert.equal(readInterfaceLocale(original), 'ru');
});

test('invalid or inaccessible storage falls back to Russian and reports an unsaved preference', () => {
  const unavailable = () => { throw new Error('test storage unavailable'); };
  assert.equal(readInterfaceLocale({ getItem: () => 'de' }), 'ru');
  assert.equal(readInterfaceLocale({ getItem: unavailable }), 'ru');
  assert.equal(readInterfaceLocale(undefined), 'ru');
  assert.equal(saveInterfaceLocale({ setItem: unavailable }, 'en'), false);
  assert.equal(saveInterfaceLocale(undefined, 'en'), false);
});

test('shell labels use the selected language without translating project names or state identifiers', () => {
  const projectName = 'Мой проект';
  assert.equal(interfaceMessages.ru.sidebar.projectChats(projectName), 'Чаты проекта Мой проект');
  assert.equal(interfaceMessages.en.sidebar.projectChats(projectName), 'Chats in Мой проект');
  assert.equal(interfaceMessages.en.sidebar.screens.chats, 'Chats');
  assert.equal(interfaceMessages.ru.settings.language, 'Язык интерфейса');
  assert.equal(interfaceMessages.en.settings.language, 'Interface language');
  assert.equal(interfaceMessages.en.layout.moved('context', 'left'), 'Context panel moved to the left.');
});

test('chat messages distinguish failed, unknown and completed operations in both languages', () => {
  for (const labels of Object.values(chatMessages)) {
    for (const statuses of [labels.status, labels.compact.status, labels.supplemental.status]) {
      assert.equal(new Set([statuses.failed, statuses.interrupted, statuses.succeeded]).size, 3);
    }
    assert.match(labels.activity.tokens(5, 6), /5.*6/);
  }
  assert.equal(chatMessages.ru.activity.browser.stale_ref, 'Ссылка устарела');
  assert.equal(chatMessages.en.activity.browser.stale_ref, 'Reference expired');
});
