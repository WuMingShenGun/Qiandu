import { expect, it } from 'vitest';
import { admitPool, dueGroups } from './review-queue.ts';

const clusters = [
  { id: 'late', importance: 5, ids: ['a', 'b', 'c'] },
  { id: 'lower', importance: 2, ids: ['d', 'e', 'f'] },
  { id: 'higher', importance: 4, ids: ['g', 'h', 'i'] },
];
it('admits by last judgment then importance, stops before a partial cluster and leaves isolated points last', () => {
  const pool = [...'abcdefghij'].map((id) => ({
    id,
    judgedAt: id === 'c' ? '3' : id === 'j' ? '1' : '2',
  }));
  expect(admitPool(pool, clusters, 8, 8)).toEqual([
    'g',
    'h',
    'i',
    'd',
    'e',
    'f',
  ]);
  expect(admitPool(pool, clusters, 5, 5)).toEqual(['g', 'h', 'i', 'd', 'e']);
  expect(admitPool(pool, clusters, 10, 10)).toEqual([...'ghidefabcj']);
});
it('assigns a shared point once to the earliest due cluster, breaks ties by importance and orders groups by weakness', () => {
  const due = [...'abcdefg'].map((id) => ({
    id,
    dueAt: id === 'a' ? '1' : '2',
    lastRating: id === 'g' ? 'again' : 'good',
    stability: id === 'f' ? 1 : 3,
  }));
  const groups = dueGroups(due, [
    { id: 'first', importance: 1, ids: [...'abc'] },
    { id: 'second', importance: 2, ids: [...'bcd'] },
    { id: 'third', importance: 3, ids: [...'de'] },
  ]);
  expect(groups.map((g) => [g.clusterId, g.points.map((p) => p.id)])).toEqual([
    ['first', [...'abc']],
    [null, ['g']],
    [null, ['f']],
    ['third', ['d', 'e']],
  ]);
});
