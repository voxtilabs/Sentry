import { PANEL_NAVIGATION, panelLink, panelViewCopy, resolvePanelView, supervisorSiteView } from './panel-navigation';

describe('arquitectura de vistas del panel (#289)', () => {
  it('cada vista admin conserva su destino al salir de la ruta móvil de Ronda patrón', () => {
    const capture = 'https://sentrycore.test/app/supervisor/ronda-patron';
    for (const { items } of PANEL_NAVIGATION.ADMIN) {
      for (const { view } of items) {
        expect(new URL(panelLink('ADMIN', view), capture).pathname).toBe('/app/admin');
      }
    }
  });
  it('mantiene el recinto en todas las secciones del menú web del supervisor', () => {
    for (const group of PANEL_NAVIGATION.SUPERVISOR) {
      for (const item of group.items) {
        expect(panelLink('SUPERVISOR', item.view, 'maquinaria', true))
          .toBe(`?vista=${item.view}&siteId=maquinaria`);
        expect(panelLink('SUPERVISOR', item.view, undefined, true)).toBe(`?vista=${item.view}`);
      }
    }
  });
  it.each(['visitas', 'informes'])('conserva el recinto del supervisor al entrar a %s', view => {
    expect(supervisorSiteView(view)).toBe(view);
    expect(panelLink('SUPERVISOR', view, 'recinto-a')).toBe(`?vista=${view}&siteId=recinto-a`);
    expect(panelLink('SUPERVISOR', view)).toBe(`?vista=${view}`);
  });
  it.each(['ADMIN','SUPERVISOR'] as const)('%s puede abrir destinatarios desde el menú',role=>{
    expect(resolvePanelView(role,'correos')).toBe('correos');
    expect(panelViewCopy(role,'correos').title).toBe('Correos e informes');
  });
  it.each(['ADMIN', 'SUPERVISOR', 'SUPERADMIN'] as const)(
    '%s tiene vistas únicas y una entrada de resumen',
    (role) => {
      const views = PANEL_NAVIGATION[role].flatMap((group) => group.items.map((item) => item.view));
      expect(new Set(views).size).toBe(views.length);
      expect(views).toContain('resumen');
    },
  );

  it('una vista desconocida cae al resumen sin montar un panel inventado', () => {
    expect(resolvePanelView('ADMIN', 'todo-junto')).toBe('resumen');
    expect(resolvePanelView('SUPERVISOR', undefined)).toBe('resumen');
  });

  it('diagnóstico existe solo para ADMIN y no se fuerza por query en SUPERVISOR', () => {
    const adminViews = PANEL_NAVIGATION.ADMIN.flatMap((group) => group.items.map((item) => item.view));
    const supervisorViews = PANEL_NAVIGATION.SUPERVISOR.flatMap(
      (group) => group.items.map((item) => item.view),
    );

    expect(adminViews).toContain('diagnostico');
    expect(supervisorViews).not.toContain('diagnostico');
    expect(resolvePanelView('ADMIN', 'diagnostico')).toBe('diagnostico');
    expect(resolvePanelView('SUPERVISOR', 'diagnostico')).toBe('resumen');
  });

  it('cada enlace tiene un encabezado propio', () => {
    for (const role of ['ADMIN', 'SUPERVISOR', 'SUPERADMIN'] as const) {
      for (const group of PANEL_NAVIGATION[role]) {
        for (const item of group.items) {
          const copy = panelViewCopy(role, item.view);
          expect(copy.title).toBeTruthy();
          expect(copy.subtitle).toBeTruthy();
        }
      }
    }
  });

  it('el guardia no entra en el catálogo de paneles administrativos', () => {
    expect(Object.keys(PANEL_NAVIGATION)).not.toContain('GUARDIA');
  });

  /**
   * #309. La pantalla de puntos y etiquetas necesita las DOS entradas —la del
   * menu y la del encabezado— o `resolvePanelView` la manda a 'resumen' y queda
   * inalcanzable aunque la API la acepte. Y el ADMIN NO la tiene: el sigue
   * entrando por 'recintos', que ademas administra el recinto entero.
   *
   * Que el menu no la muestre no seria control de acceso: quien autoriza es el
   * servidor. Esto solo vigila que la funcion sea alcanzable.
   */
  it('el supervisor alcanza la vista de puntos y etiquetas, y el admin sigue en recintos', () => {
    expect(resolvePanelView('SUPERVISOR', 'terreno')).toBe('terreno');
    expect(panelViewCopy('SUPERVISOR', 'terreno').title).toBe('Puntos y etiquetas');
    expect(resolvePanelView('ADMIN', 'terreno')).toBe('resumen');
    expect(resolvePanelView('SUPERVISOR', 'recintos')).toBe('recintos');
    expect(panelViewCopy('SUPERVISOR', 'recintos').title).toBe('Todos mis recintos');
  });

  it.each(['ADMIN', 'SUPERADMIN'] as const)('%s puede gestionar los accesos de supervisión', (role) => {
    expect(resolvePanelView(role, 'supervision')).toBe('supervision');
    expect(resolvePanelView('SUPERVISOR', 'supervision')).toBe('resumen');
  });
});
