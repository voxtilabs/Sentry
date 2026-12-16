import { PlazosRecuperacion } from './guard-recuperacion-plazos';

it('espacia siete colas cerradas sin cambios y mantiene intentos hasta el final de la hora', () => {
  const plazos = new PlazosRecuperacion();
  let intentos = 0;
  let ultimo = 0;
  for (let t = 0; t < 3600_000; t += 10_000) {
    for (let i = 0; i < 7; i++) {
      const id = String(i);
      if (!plazos.corresponde(id, 'igual', t)) continue;
      plazos.cerrada(id, 'igual', t);
      intentos++;
      ultimo = t;
    }
  }
  expect(ultimo).toBeGreaterThanOrEqual(3300_000);
  expect(intentos).toBe(7 * 17);
});

it('no frena los tres primeros intentos, otra ronda, un cambio ni la reconexión', () => {
  const plazos = new PlazosRecuperacion();
  for (const t of [0, 10_000, 20_000]) {
    expect(plazos.corresponde('a', 'viejo', t)).toBe(true);
    plazos.cerrada('a', 'viejo', t);
  }
  expect(plazos.corresponde('a', 'viejo', 30_000)).toBe(false);
  expect(plazos.corresponde('b', 'viejo', 30_000)).toBe(true);
  expect(plazos.corresponde('a', 'nuevo', 30_000)).toBe(true);
  plazos.reiniciar();
  expect(plazos.corresponde('a', 'viejo', 30_000)).toBe(true);
});
