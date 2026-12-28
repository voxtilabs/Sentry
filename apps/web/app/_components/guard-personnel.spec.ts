import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { GuardPersonnel } from './guard-personnel';

it.each([undefined, 'recinto-asignado'])('permite iniciar el alta con alcance %s', siteId => {
  const html = renderToStaticMarkup(createElement(GuardPersonnel, {
    apiUrl: '/api', centralSite: true, canCreate: true, siteId,
  }));
  expect(html).toMatch(/<button[^>]*>Agregar guardia<\/button>/);
});

it('oculta el alta cuando la vista es de consulta', () => {
  const html = renderToStaticMarkup(createElement(GuardPersonnel, { apiUrl: '/api' }));
  expect(html).not.toContain('Agregar guardia');
});
