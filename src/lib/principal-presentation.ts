import type { Principal } from '../types';
import { t } from './i18n';

const nameSegmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

export function nameInitial(name: string): string {
  for (const { segment } of nameSegmenter.segment(name.trim().normalize('NFC'))) return segment.toUpperCase();
  return '?';
}

export function principalBio(person: Pick<Principal, 'kind' | 'bio'>): string {
  const bio = typeof person.bio === 'string' ? person.bio : '';
  return person.kind === 'human' && !bio.trim() ? t('这里描述不了我') : bio;
}

export function onlineFirst<T extends { online: boolean }>(items: readonly T[]): T[] {
  return [...items].sort((first, second) => Number(second.online) - Number(first.online));
}

export function companionOwnerLabel(
  person: Pick<Principal, 'kind' | 'ownerId'>,
  principals: readonly Pick<Principal, 'id' | 'kind' | 'name'>[],
): string | null {
  if (person.kind !== 'agent') return null;
  const owner = principals.find(candidate => candidate.id === person.ownerId && candidate.kind === 'human');
  return owner?.name.trim() ? t('{0}的伙伴', { 0: owner.name }) : t('伙伴');
}
