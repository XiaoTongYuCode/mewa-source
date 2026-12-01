import assert from 'node:assert/strict';
import test from 'node:test';
import { companionOwnerLabel, onlineFirst, principalBio } from './principal-presentation';
import { getLanguagePreference, setLanguagePreference } from './i18n';
import type { Principal } from '../types';

test('online-first presentation is stable within each group and does not mutate the supplied list or people', () => {
  const first = Object.freeze({ id: 'offline-first', online: false });
  const second = Object.freeze({ id: 'online-first', online: true });
  const third = Object.freeze({ id: 'offline-second', online: false });
  const fourth = Object.freeze({ id: 'online-second', online: true });
  const source = Object.freeze([first, second, third, fourth]);
  const ordered = onlineFirst(source);
  assert.deepEqual(ordered.map(person => person.id), ['online-first', 'online-second', 'offline-first', 'offline-second']);
  assert.deepEqual(source.map(person => person.id), ['offline-first', 'online-first', 'offline-second', 'online-second']);
  assert.notEqual(ordered, source);
  assert.equal(ordered[0], second);
});

test('missing human bios receive localized authored copy while real bios and companion bios remain untouched', () => {
  const preference = getLanguagePreference();
  try {
    setLanguagePreference('zh-CN');
    for (const bio of ['', ' \n\t ']) assert.equal(principalBio({ kind: 'human', bio }), '这里描述不了我');
    const actualBio = '  我喜欢徒步，AI 也描述不了我 \n';
    assert.equal(principalBio({ kind: 'human', bio: actualBio }), actualBio);
    for (const bio of ['', ' \n ', '愿意陪你一起聊聊']) assert.equal(principalBio({ kind: 'agent', bio }), bio);
    setLanguagePreference('en');
    assert.equal(principalBio({ kind: 'human', bio: ' ' }), 'A bio can’t sum me up.');
    assert.equal(principalBio({ kind: 'human', bio: actualBio }), actualBio);
  } finally { setLanguagePreference(preference); }
});

test('companion labels distinguish identical names by real human owner and never reveal missing or agent owner IDs', () => {
  const preference = getLanguagePreference();
  try {
    setLanguagePreference('zh-CN');
    const principals: Pick<Principal, 'id' | 'kind' | 'name'>[] = [
      { id: 'alice', kind: 'human', name: 'Alice' }, { id: 'bob', kind: 'human', name: 'Bob' }, { id: 'other-agent', kind: 'agent', name: 'Other' },
    ];
    const first = { id: 'agent-one', name: 'Same', kind: 'agent' as const, ownerId: 'alice' };
    const second = { id: 'agent-two', name: 'Same', kind: 'agent' as const, ownerId: 'bob' };
    assert.equal(companionOwnerLabel(first, principals), 'Alice的伙伴');
    assert.equal(companionOwnerLabel(second, principals), 'Bob的伙伴');
    for (const ownerId of [undefined, 'PRIVATE_OWNER_ID', 'other-agent']) assert.equal(companionOwnerLabel({ kind: 'agent', ownerId }, principals), '伙伴');
    assert.equal(companionOwnerLabel({ kind: 'human' }, principals), null);
    setLanguagePreference('en');
    assert.equal(companionOwnerLabel(second, principals), "Bob's companion");
  } finally { setLanguagePreference(preference); }
});
