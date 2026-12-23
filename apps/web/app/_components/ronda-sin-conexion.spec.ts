import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from '@jest/globals';

const pageSource = readFileSync(join(__dirname, '../ronda-sin-conexion/page.tsx'), 'utf8');

describe('pantalla ronda-sin-conexion reconecta automáticamente', () => {
  it('no agrega aviso ni botón manual de reintento cuando solo existe acceso de portería (entrance)', () => {
    const start = pageSource.indexOf(': entrance ?');
    const end = pageSource.indexOf(': <section className="management-card guard-reconnect"');
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);

    const entranceBranch = pageSource.slice(start, end);
    expect(entranceBranch).not.toContain('Reintentar conexión');
    expect(entranceBranch).not.toContain('Sin conexión para cargar rondas');
    expect(entranceBranch).toContain('guard-offline-title');
  });

  it('acota el reintento automático sin ronda activa a 5 s y resetea attempts durante el enfriamiento', () => {
    expect(pageSource).toContain('Math.min(saved ? 10_000 : 5_000, 1500 * 2 ** attempts++)');
    expect(pageSource).toContain('attempts = 0;\n              return false;');
  });

  it('escucha online, pageshow, focus y visibilitychange para reconectar sin intervención', () => {
    expect(pageSource).toContain("window.addEventListener('online', resume);");
    expect(pageSource).toContain("window.addEventListener('pageshow', resume);");
    expect(pageSource).toContain("window.addEventListener('focus', resume);");
    expect(pageSource).toContain("document.addEventListener('visibilitychange', resume);");
    expect(pageSource).toContain("window.removeEventListener('focus', resume);");
  });

  it('declara data-guard-offline="2" para evitar interferencia del guion legado', () => {
    expect(pageSource).toContain('data-guard-offline="2"');
  });
});
