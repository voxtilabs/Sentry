export type PanelRole = 'ADMIN' | 'SUPERVISOR' | 'SUPERADMIN';

const SITE_VIEWS = new Set(['recintos', 'terreno', 'monitoreo', 'visitas', 'informes', 'revisiones', 'correos']);

export function supervisorSiteView(view: string): string {
  return SITE_VIEWS.has(view) ? view : 'recintos';
}

export function staffViewQuery(view: string, siteId?: string, overviewScope?: string): string {
  const params = new URLSearchParams({ vista: view });
  if (siteId) params.set('siteId', siteId);
  else if (view === 'resumen' && overviewScope) params.set('alcance', overviewScope);
  return `?${params}`;
}

export function panelLink(role: PanelRole, view: string, siteId?: string, centralSite = false): string {
  // The directory is the explicit way back to the list of all assigned sites.
  const query = staffViewQuery(view, role === 'SUPERVISOR' && (centralSite || (view !== 'recintos' && SITE_VIEWS.has(view))) ? siteId : undefined);
  // Android abre Ronda patrón en la ruta que permite el GPS nativo. Los demás
  // destinos del menú admin deben volver a su panel aunque se abran desde ahí.
  return role === 'ADMIN' ? `/app/admin${query}` : query;
}

export interface PanelNavigationItem {
  view: string;
  icon: string;
  label: string;
}

export interface PanelNavigationGroup {
  label: string;
  items: PanelNavigationItem[];
  collapsible?: boolean;
}

export const PANEL_NAVIGATION: Record<PanelRole, PanelNavigationGroup[]> = {
  ADMIN: [
    { label: 'Inicio', items: [{ view: 'resumen', icon: '⌂', label: 'Resumen' }] },
    {
      label: 'Operación',
      items: [
        { view: 'ronda-patron', icon: '⌖', label: 'Ronda patrón' },
        { view: 'visitas', icon: '+', label: 'Registro de visitas' },
        { view: 'informes', icon: '▤', label: 'Informes' },
        { view: 'revisiones', icon: '▤', label: 'Revisiones' },
        { view: 'envios', icon: '✉', label: 'Historial de envíos' },
        { view: 'correos', icon: '✉', label: 'Correos e informes' },
      ],
    },
    {
      label: 'Organización',
      items: [
        { view: 'personas', icon: '♙', label: 'Personas y acceso' },
        { view: 'clientes', icon: '▦', label: 'Clientes' },
        { view: 'recintos', icon: '▦', label: 'Recintos' },
        { view: 'supervision', icon: '♙', label: 'Accesos de supervisión' },
      ],
    },
    {
      label: 'Configuración',
      items: [
        { view: 'facturacion', icon: '▧', label: 'Facturación' },
        { view: 'reglas', icon: '⚙', label: 'Reglas' },
        { view: 'marca', icon: '◆', label: 'Marca' },
      ],
    },
    {
      label: 'Control',
      items: [
        { view: 'cumplimiento', icon: '⚖', label: 'Privacidad y ubicación' },
        { view: 'diagnostico', icon: '◇', label: 'Diagnóstico de la app' },
        { view: 'sesiones', icon: '◉', label: 'Sesiones' },
        { view: 'guia', icon: '?', label: 'Guía de uso' },
      ],
    },
  ],
  SUPERVISOR: [
    { label: 'Inicio', items: [{ view: 'resumen', icon: '⌂', label: 'Resumen' }] },
    {
      label: 'Operación',
      items: [
        { view: 'recintos', icon: '▦', label: 'Todos mis recintos' },
        { view: 'planificacion', icon: '⌁', label: 'Planificación' },
        // #309. Comodidad de navegacion, NO control de acceso: quien autoriza es
        // el servidor (`checkpoints:manage` + supervisor_sites). Si esta entrada
        // faltara, `resolvePanelView` mandaria la vista a 'resumen' y la pantalla
        // quedaria inalcanzable aunque la API la acepte.
        { view: 'ronda-patron', icon: '⌖', label: 'Ronda patrón' },
        { view: 'terreno', icon: '▣', label: 'Puntos y etiquetas' },
        { view: 'monitoreo', icon: '●', label: 'Monitoreo en vivo' },
        { view: 'visitas', icon: '+', label: 'Registro de visitas' },
        { view: 'informes', icon: '▤', label: 'Informes' },
        { view: 'revisiones', icon: '▤', label: 'Revisiones' },
        { view: 'correos', icon: '✉', label: 'Correos e informes' },
        { view: 'personas', icon: '♙', label: 'Guardias' },
      ],
    },
    {
      label: 'Cuenta',
      items: [
        { view: 'consentimiento', icon: '⌖', label: 'Mi ubicación' },
        { view: 'sesiones', icon: '◉', label: 'Sesiones' },
        { view: 'guia', icon: '?', label: 'Guía de uso' },
      ],
    },
  ],
  SUPERADMIN: [
    {
      label: 'Plataforma',
      items: [
        { view: 'resumen', icon: '⌂', label: 'Empresas y licencias' },
        { view: 'grupos', icon: '▦', label: 'Grupos empresariales' },
        { view: 'facturacion', icon: '▧', label: 'Facturación' },
        { view: 'supervision', icon: '♙', label: 'Accesos de supervisión' },
        { view: 'sesiones', icon: '◉', label: 'Sesiones' },
      ],
    },
  ],
};

export function panelNavigation(role: PanelRole, web = false, contractor = false): PanelNavigationGroup[] {
  const navigation = PANEL_NAVIGATION[role];
  if (role === 'ADMIN' && contractor) {
    const items = navigation.flatMap(group => group.items);
    const group = (label: string, views: string[], collapsible = false) => ({
      label, collapsible, items: views.map(view => items.find(item => item.view === view)!).map(item => {
        if (item.view === 'recintos') return { ...item, label: 'Instalaciones' };
        if (item.view === 'personas') return { ...item, label: 'Guardias y acceso' };
        if (item.view === 'reglas') return { ...item, label: 'Configuración' };
        return item;
      }),
    });
    return [
      group('Inicio', ['resumen']),
      group('Organización', ['clientes', 'recintos', 'personas']),
      group('Operación', ['ronda-patron', 'informes', 'visitas', 'revisiones'], true),
      group('Administración', ['reglas', 'correos', 'facturacion'], true),
      group('Más opciones', ['supervision', 'envios', 'marca', 'cumplimiento', 'diagnostico', 'sesiones'], true),
      group('Ayuda', ['guia']),
    ];
  }
  return navigation.map(group => ({
    ...group, items: group.items.filter(item => item.view !== 'clientes' && (item.view !== 'guia' || web)
      && (item.view !== 'consentimiento' || !web || role !== 'SUPERVISOR')),
  }));
}

export function resolvePanelView(role: PanelRole, requested: string | undefined, web = false, contractor = false): string {
  const views = panelNavigation(role, web, contractor).flatMap(group => group.items.map(item => item.view));
  return requested && views.includes(requested) ? requested : 'resumen';
}

export function panelViewCopy(role: PanelRole, view: string): { title: string; subtitle: string } {
  const copy: Record<PanelRole, Record<string, { title: string; subtitle: string }>> = {
    ADMIN: {
      guia: { title: 'Guía de uso', subtitle: 'Pasos para configurar tus recintos y empezar a operar.' },
      clientes: { title: 'Clientes e instalaciones', subtitle: 'Administra tus instalaciones y las de tus clientes desde la misma cuenta.' },
      facturacion: { title: 'Facturación', subtitle: 'Suscripción, datos tributarios y documentos de tu empresa.' },
      supervision: {title:'Accesos de supervisión',subtitle:'Asigna los recintos de tus empresas a cada supervisor.'},
      resumen: { title: 'Resumen de la empresa', subtitle: 'Lo que requiere atención en la operación actual.' },
      'ronda-patron': { title: 'Ronda patrón', subtitle: 'Prepara el recinto, la ruta y las etiquetas antes de grabar.' },
      visitas: { title: 'Registro de visitas', subtitle: 'Ingresos y salidas de los recintos autorizados.' },
      revisiones: { title: 'Revisiones', subtitle: 'Cierra rondas pendientes y revisa las incompletas.' },
      informes: { title: 'Informes de operación', subtitle: 'Cumplimiento, tendencias y evidencia de las rondas.' },
      envios: { title: 'Historial de envíos', subtitle: 'Confirma qué comunicaciones salieron y si llegaron.' },
      correos: {title:'Correos e informes',subtitle:'Configura alertas y resúmenes diarios, semanales o mensuales por recinto.'},
      personas: { title: 'Personas y acceso', subtitle: 'Administra usuarios, roles y protección de ingreso.' },
      recintos: { title: 'Recintos', subtitle: 'Organiza instalaciones y sus puntos de control.' },
      reglas: { title: 'Reglas de operación', subtitle: 'Define cómo trabaja la empresa y qué evidencia exige.' },
      marca: { title: 'Marca de la empresa', subtitle: 'Controla la identidad que ve tu equipo y reciben tus clientes.' },
      cumplimiento: { title: 'Privacidad y ubicación', subtitle: 'Gestiona el aviso de la app y consulta las aceptaciones.' },
      diagnostico: { title: 'Diagnóstico de la app', subtitle: 'Revisa fallas agregadas sin exponer datos de personas.' },
      sesiones: { title: 'Sesiones activas', subtitle: 'Revisa y revoca dispositivos con acceso a tu cuenta.' },
    },
    SUPERVISOR: {
      guia: { title: 'Guía de uso', subtitle: 'Pasos para preparar rondas y consultar la operación de tus recintos.' },
      recintos: {title:'Todos mis recintos',subtitle:'Accede a puntos, seguimiento e informes de tus empresas asignadas.'},
      correos: {title:'Correos e informes',subtitle:'Configura alertas y resúmenes de tus recintos asignados.'},
      personas: {title:'Guardias de mis recintos',subtitle:'Crea guardias y completa la identificación opcional del personal asignado.'},
      resumen: { title: 'Mis recintos', subtitle: 'Estado actual de los recintos que tienes asignados.' },
      planificacion: { title: 'Planificación', subtitle: 'Programa turnos, recorridos y tareas de terreno.' },
      'ronda-patron': { title: 'Ronda patrón', subtitle: 'Registra el recorrido de referencia y la posición GPS de cada NFC.' },
      terreno: { title: 'Puntos y etiquetas', subtitle: 'Da de alta puntos de control y vincula sus etiquetas NFC en tus recintos.' },
      monitoreo: { title: 'Monitoreo en vivo', subtitle: 'Sigue las rondas activas de tus recintos asignados.' },
      visitas: { title: 'Registro de visitas', subtitle: 'Ingresos y salidas de los recintos autorizados.' },
      revisiones: { title: 'Revisiones', subtitle: 'Cierra rondas pendientes y revisa las incompletas.' },
      informes: { title: 'Informes', subtitle: 'Analiza cumplimiento y revisa rondas por recinto.' },
      consentimiento: { title: 'Mi ubicación', subtitle: 'Revisa el aviso aplicable al trabajo en terreno.' },
      sesiones: { title: 'Sesiones activas', subtitle: 'Revisa y revoca dispositivos con acceso a tu cuenta.' },
    },
    SUPERADMIN: {
      facturacion: { title: 'Facturación', subtitle: 'Configura Mercado Pago y administra la entrega de facturas.' },
      grupos: { title: 'Grupos empresariales', subtitle: 'Agrupa empresas y define los recintos que supervisa cada persona.' },
      supervision: {title:'Accesos de supervisión',subtitle:'Administra las asignaciones de supervisores por empresa y recinto.'},
      resumen: { title: 'Administración de la plataforma', subtitle: 'Empresas, licencias y acceso a la plataforma.' },
      sesiones: { title: 'Sesiones activas', subtitle: 'Revisa y revoca dispositivos con acceso a tu cuenta.' },
    },
  };
  return copy[role][view] ?? copy[role].resumen!;
}
