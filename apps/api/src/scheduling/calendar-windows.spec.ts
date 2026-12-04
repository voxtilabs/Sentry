import { calendarWindows } from './scheduling.service';

describe('ventanas manuales del calendario', () => {
  const startsAt = new Date('2026-12-04T01:00:00Z');
  const endsAt = new Date('2026-12-04T09:00:00Z');
  const minutes = 45 * 60_000;

  it('ubica cuatro rondas sin solapamiento en un turno que cruza medianoche local', () => {
    const windows = calendarWindows(startsAt, endsAt, null, { mode: 'random', durationMinutes: 45 }, +startsAt - 60_000);
    expect(windows).toHaveLength(4);
    for (const [i, window] of windows.entries()) {
      const previous = windows[i - 1];
      expect(+window.start).toBeGreaterThanOrEqual(previous ? +previous.end : +startsAt);
      expect(+window.end).toBeLessThanOrEqual(+endsAt);
      expect(+window.end - +window.start).toBe(minutes);
    }
  });

  it('programa una ronda a la hora elegida y rechaza ventanas fuera de turno', () => {
    const fixed = new Date('2026-12-04T05:30:00Z');
    const input = { mode: 'fixed', durationMinutes: 45 } as const;
    expect(calendarWindows(startsAt, endsAt, fixed, input, +startsAt)).toEqual([
      { start: fixed, end: new Date(+fixed + minutes) },
    ]);
    expect(() => calendarWindows(startsAt, endsAt, fixed, input, +fixed + 60_000)).toThrow();
    expect(() => calendarWindows(startsAt, endsAt, endsAt, input, +startsAt)).toThrow();
  });
});
