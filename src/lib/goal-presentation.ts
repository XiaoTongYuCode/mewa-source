import type { GoalItem } from '../initiative-types';

export function goalGroups<T extends Pick<GoalItem, 'status' | 'scheduleId'>>(items: readonly T[], history = false) {
  const visible = items.filter(item => history === ['completed', 'cancelled'].includes(item.status));
  return [
    { kind: 'tracking' as const, items: visible.filter(item => !!item.scheduleId) },
    { kind: 'goals' as const, items: visible.filter(item => !item.scheduleId) },
  ].filter(group => group.items.length > 0);
}
