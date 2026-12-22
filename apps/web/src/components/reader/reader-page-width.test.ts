import { describe, expect, it } from 'vitest';
import { computeAutoBasePageWidth } from './reader-page-width.ts';

describe('reader auto page width', () => {
  it('reserves full desktop chrome on desktop viewports even when a docked sidebar narrows the container', () => {
    expect(computeAutoBasePageWidth(1280, 1280)).toBe(760);
    expect(computeAutoBasePageWidth(1000, 1280)).toBe(760);
    expect(computeAutoBasePageWidth(920, 1280)).toBe(760);
    expect(computeAutoBasePageWidth(768, 1024)).toBe(608);
    expect(computeAutoBasePageWidth(729, 1024)).toBe(569);
    expect(computeAutoBasePageWidth(580, 1024)).toBe(420);
    expect(computeAutoBasePageWidth(424, 1024)).toBe(280);
  });

  it('reserves sm-only chrome between 640 and 767 viewport widths', () => {
    expect(computeAutoBasePageWidth(767, 767)).toBe(659);
    expect(computeAutoBasePageWidth(700, 700)).toBe(592);
    expect(computeAutoBasePageWidth(640, 700)).toBe(532);
    expect(computeAutoBasePageWidth(400, 700)).toBe(292);
  });

  it('reserves mobile chrome below 640 viewport width', () => {
    expect(computeAutoBasePageWidth(639, 639)).toBe(603);
    expect(computeAutoBasePageWidth(400, 400)).toBe(364);
    expect(computeAutoBasePageWidth(360, 360)).toBe(324);
  });

  it('keeps the 280px floor and stays within the 760px cap', () => {
    expect(computeAutoBasePageWidth(100, 1280)).toBe(280);
    expect(computeAutoBasePageWidth(0, 0)).toBe(280);
    expect(computeAutoBasePageWidth(Number.NaN, 1024)).toBe(280);
    expect(computeAutoBasePageWidth(700, Number.NaN)).toBe(592);
    expect(computeAutoBasePageWidth(Number.POSITIVE_INFINITY, 1280)).toBe(760);
  });
});
