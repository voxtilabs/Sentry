import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from '@jest/globals';

const pageSource = readFileSync(join(__dirname, '../ronda-sin-conexion/page.tsx'), 'utf8');

describe('pantalla ronda-sin-conexion con portería cacheada', () => {
  it('muestra aviso y botón de reintento manual cuando solo existe acceso de portería (entrance)', () => {
    const start = pageSource.indexOf(': entrance ?');
    const end = pageSource.indexOf(': <section className="management-card guard-reconnect"');
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);

    const entranceBranch = pageSource.slice(start, end);
    expect(entranceBranch).toContain('role="status"');
    expect(entranceBranch).toContain('Sin conexión para cargar rondas');
    expect(entranceBranch).toContain('Reintentar conexión');
    expect(entranceBranch).toContain('onClick={() => retry.current()}');
    expect(entranceBranch).toContain('disabled={retrying}');
  });

  it('mantiene el botón Reintentar deshabilitado durante un reintento manual en la rama sin portería', () => {
    const start = pageSource.indexOf(': <section className="management-card guard-reconnect"');
    expect(start).toBeGreaterThan(-1);

    const fallbackBranch = pageSource.slice(start);
    expect(fallbackBranch).toContain('disabled={retrying}');
    expect(fallbackBranch).toContain('onClick={() => retry.current()}');
    expect(fallbackBranch).toContain('Reintentar');
  });

  it('no activa retrying antes de validar stopped/running/hidden y lo libera con resguardo', () => {
    const guardIndex = pageSource.indexOf('if (stopped || running || document.hidden) return;');
    const setTrueIndex = pageSource.indexOf('if (manual) setRetrying(true);');
    expect(guardIndex).toBeGreaterThan(-1);
    expect(setTrueIndex).toBeGreaterThan(guardIndex);
    expect(pageSource).toContain('if (!stopped) {');
    expect(pageSource).toContain('if (manual) setRetrying(false);');
  });

  it('declara data-guard-offline="2" para evitar interferencia del guion legado', () => {
    expect(pageSource).toContain('data-guard-offline="2"');
  });
});
