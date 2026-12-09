'use client';

import {
  createContext, useContext, useEffect, useRef, useState, type CSSProperties, type ReactNode,
} from 'react';
import { useRouter } from 'next/navigation';
import { IconArrowLeft, IconArrowRight, IconCompass, IconX } from '@tabler/icons-react';
import { panelLink, type PanelRole } from './panel-navigation';
import styles from './staff-tour.module.css';

const topics = {
  menu: { title: 'Navegación', description: 'Abre el menú para cambiar de sección. El botón Tour por la web está al pie.' },
  scope: { title: 'Tu espacio de trabajo', description: 'El encabezado indica el contexto actual. En supervisión, úsalo para cambiar de recinto o consultar todos tus recintos.' },
  resumen: { title: 'Resumen', description: 'Consulta el estado de las rondas. Pulsa una cifra para abrir los informes del período o explorar la métrica.' },
  period: { title: 'Período del resumen', description: 'Usa 7, 30 o 90 días, o aplica tus propias fechas. El mismo período pasa a Informes al pulsar una cifra de rondas.' },
  metrics: { title: 'Indicadores del resumen', description: 'Pulsa Rondas o un estado para consultar su lista. Cumplimiento, GPS y Tareas abren sus gráficos.' },
  clientes: { title: 'Clientes', description: 'Agrega cada cliente y agrupa bajo su nombre las instalaciones que operas para él.' },
  recintos: { title: 'Recintos e instalaciones', description: 'Abre un recinto para consultar sus puntos y su acceso. En administración, puedes organizar instalaciones propias o de un cliente.' },
  personas: { title: 'Guardias y acceso', description: 'Crea guardias y vincúlalos a las instalaciones donde trabajan. Cada teléfono ingresa con el código de su instalación.' },
  planificacion: { title: 'Planificación', description: 'Selecciona un recinto y programa las rondas para el turno del guardia.' },
  'ronda-patron': { title: 'Ronda patrón', description: 'Prepara la ruta y las tareas aquí. Para grabar el recorrido, abre Ronda patrón en la app Android, activa la ubicación y escanea cada etiqueta NFC.' },
  terreno: { title: 'Puntos y etiquetas', description: 'Consulta los puntos de control y vincula la etiqueta NFC de cada punto del recinto.' },
  monitoreo: { title: 'Monitoreo en vivo', description: 'Selecciona el recinto para seguir las rondas activas y sus últimas posiciones recibidas.' },
  visitas: { title: 'Registro de visitas', description: 'Consulta ingresos y salidas. Busca por nombre, RUN o patente y combina la búsqueda con los filtros del historial.' },
  informes: { title: 'Informes', description: 'Filtra por recinto, fechas y estado. Abre una ronda para ver su evidencia o descarga un resumen PDF del recinto.' },
  correos: { title: 'Correos e informes', description: 'Configura quién recibe alertas y resúmenes, con qué frecuencia y qué evidencia se adjunta.' },
  guia: { title: 'Guía de uso', description: 'Vuelve a estas instrucciones y capturas cuando las necesites. Aquí también puedes repetir el tour.' },
  envios: { title: 'Historial de envíos', description: 'Consulta los intentos de envío de informes y su estado de entrega.' },
  supervision: { title: 'Accesos de supervisión', description: 'Define los recintos que puede consultar y administrar cada supervisor.' },
  reglas: { title: 'Configuración de la operación', description: 'Ajusta los requisitos que aplican durante las rondas.' },
  facturacion: { title: 'Facturación', description: 'Consulta la suscripción, los datos tributarios y los documentos de la empresa.' },
  marca: { title: 'Marca', description: 'Configura el nombre y la imagen que usa tu equipo en el panel.' },
  cumplimiento: { title: 'Privacidad y ubicación', description: 'Consulta el aviso de ubicación de la app y las aceptaciones registradas.' },
  diagnostico: { title: 'Diagnóstico de la app', description: 'Consulta las señales técnicas de los dispositivos para investigar problemas reportados.' },
  sesiones: { title: 'Sesiones', description: 'Revisa las sesiones abiertas de tu cuenta y revoca un dispositivo cuando corresponda.' },
} satisfies Record<string, { title: string; description: string }>;

type Step = { view: string; target: string; title: string; description: string };
type Rect = { left: number; top: number; width: number; height: number };

const access = createContext<(() => void) | null>(null);
type Topic = keyof typeof topics;
const section = (view: Topic): Step => ({ view, target: view, ...topics[view] });

export function StaffTourTrigger({ onBeforeStart, variant = 'rail' }: {
  onBeforeStart?: () => void; variant?: 'rail' | 'inline';
}) {
  const start = useContext(access);
  if (!start) return null;
  return <button type="button" data-tour-launch className={variant === 'inline' ? 'secondary-button' : styles.launch}
    onClick={() => { onBeforeStart?.(); start(); }}>
    <IconCompass size={19} aria-hidden="true" /> Tour por la web
  </button>;
}

function position(target: Rect | null, panel: DOMRect): CSSProperties {
  const gap = 19;
  const inset = 12;
  const width = window.innerWidth;
  const height = window.innerHeight;
  const center = { left: (width - panel.width) / 2, top: Math.max(inset, (height - panel.height) / 2) };
  if (!target) return center;
  const right = target.left + target.width;
  const bottom = target.top + target.height;
  const fitX = (x: number) => Math.max(inset, Math.min(width - panel.width - inset, x));
  const fitY = (y: number) => Math.max(inset, Math.min(height - panel.height - inset, y));
  if (right + gap + panel.width <= width - inset) {
    return { left: right + gap, top: fitY(target.top), '--tour-side': 'right' } as CSSProperties;
  }
  if (target.left - gap - panel.width >= inset) {
    return { left: target.left - gap - panel.width, top: fitY(target.top), '--tour-side': 'left' } as CSSProperties;
  }
  if (bottom + gap + panel.height <= height - inset) {
    return { left: fitX(target.left), top: bottom + gap, '--tour-side': 'bottom' } as CSSProperties;
  }
  if (target.top - gap - panel.height >= inset) {
    return { left: fitX(target.left), top: target.top - gap - panel.height, '--tour-side': 'top' } as CSSProperties;
  }
  return { left: center.left, top: bottom <= height / 2 ? fitY(bottom + gap) : inset };
}

export function StaffTour({ role, enabled, contractor, activeView, siteId, children }: {
  role: PanelRole; enabled: boolean; contractor: boolean; activeView: string; siteId?: string; children: ReactNode;
}) {
  const router = useRouter();
  const [index, setIndex] = useState<number | null>(null);
  const [positioned, setPositioned] = useState(false);
  const [hint, setHint] = useState<Topic | null>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const bubble = useRef<HTMLElement>(null);
  const highlight = useRef<HTMLDivElement>(null);
  const arrow = useRef<HTMLSpanElement>(null);
  const title = useRef<HTMLHeadingElement>(null);
  const steps = [
    { view: 'resumen', target: 'scope', title: 'Tu espacio de trabajo', description: role === 'SUPERVISOR'
      ? topics.scope.description : 'Estás en el panel de tu empresa. Usa el menú para navegar entre organización, operación y ayuda.' },
    { view: 'resumen', target: 'period', ...topics.period },
    { view: 'resumen', target: 'metrics', ...topics.metrics },
    ...(contractor ? [section('clientes')] : []),
    section('recintos'),
    role === 'SUPERVISOR' ? {
      ...section('personas'),
      description: 'Administra a los guardias del recinto y abre Jornadas de guardias para consultar sus ingresos y salidas.',
    } : section('personas'),
    ...(role === 'SUPERVISOR' ? [section('planificacion')] : []),
    section('ronda-patron'),
    ...(role === 'SUPERVISOR' ? [section('terreno'), section('monitoreo')] : []),
    section('visitas'), section('informes'), section('correos'), section('guia'),
  ];
  const step = index === null ? null : steps[index];
  const targetView = step?.view;
  const targetName = step?.target;
  const open = index !== null;
  const changingView = activeView !== targetView;

  function go(next: number) {
    const destination = steps[next]?.view;
    if (!destination) return;
    setHint(null);
    setPositioned(previous => destination === activeView && previous);
    setIndex(next);
    if (destination !== activeView) router.push(panelLink(role, destination, siteId, role === 'SUPERVISOR'), { scroll: false });
  }

  useEffect(() => {
    const modal = dialog.current;
    if (!open || !modal) return;
    modal.showModal();
    return () => modal.close();
  }, [open]);

  useEffect(() => {
    if (!targetView || !targetName || activeView !== targetView) return;
    const popup = bubble.current;
    const frame = highlight.current;
    const pointer = arrow.current;
    if (!popup || !frame || !pointer) return;
    const workspace = document.querySelector('[data-web-panel]');
    if (!workspace) return;
    let previous: HTMLElement | null = null;
    let animation = 0;
    const layout = () => {
      const visible = (element: HTMLElement) => element.getClientRects().length > 0;
      const exact = workspace.querySelector<HTMLElement>(`[data-tour-detail="${targetName}"]`)
        ?? workspace.querySelector<HTMLElement>(`[data-tour-main="${targetName}"]`) ?? [...workspace.querySelectorAll<HTMLElement>(`[data-tour-topic="${targetName}"]`)]
        .find(element => visible(element) && element.closest('main') === workspace);
      const heading = workspace.querySelector<HTMLElement>('h1');
      const target = exact ?? heading;
      if (!target) return;
      if (target !== previous) {
        previous = target;
        const rect = target.getBoundingClientRect();
        if (rect.top < 0 || rect.bottom > window.innerHeight) {
          target.scrollIntoView({ block: 'center', behavior: 'instant' });
        }
      }
      const rect = target.getBoundingClientRect();
      const top = Math.max(4, rect.top - 5);
      const left = Math.max(4, rect.left - 5);
      const bounds = {
        top, left, width: Math.max(0, Math.min(rect.right + 5, innerWidth - 4) - left),
        height: Math.max(0, Math.min(rect.bottom + 5, innerHeight - 4) - top),
      };
      Object.assign(frame.style, { width: `${bounds.width}px`, height: `${bounds.height}px`, transform: `translate(${left}px,${top}px)` });
      const placement = position(bounds, popup.getBoundingClientRect());
      popup.style.left = `${placement.left}px`;
      popup.style.top = `${placement.top}px`;
      const side = (placement as Record<string, string>)['--tour-side'];
      pointer.dataset.side = side ?? '';
      const px = bounds.left + bounds.width / 2 - Number(placement.left);
      const py = bounds.top + bounds.height / 2 - Number(placement.top);
      pointer.style.setProperty('--arrow-x', `${Math.max(26, Math.min(popup.offsetWidth - 26, px))}px`);
      pointer.style.setProperty('--arrow-y', `${Math.max(26, Math.min(popup.offsetHeight - 26, py))}px`);
      setPositioned(true);
    };
    const schedule = () => {
      cancelAnimationFrame(animation);
      animation = requestAnimationFrame(layout);
    };
    const observer = new MutationObserver(schedule);
    observer.observe(workspace, { childList: true, subtree: true });
    const resize = new ResizeObserver(schedule);
    resize.observe(popup);
    resize.observe(workspace);
    window.addEventListener('resize', schedule);
    window.addEventListener('scroll', schedule, true);
    schedule();
    return () => {
      cancelAnimationFrame(animation);
      observer.disconnect();
      resize.disconnect();
      window.removeEventListener('resize', schedule);
      window.removeEventListener('scroll', schedule, true);
    };
  }, [activeView, targetName, targetView]);

  useEffect(() => {
    if (index !== null && activeView === targetView) title.current?.focus({ preventScroll: true });
  }, [index, activeView, targetView]);

  function close() {
    if (index === null) return;
    setIndex(null);
    setHint(null);
    setPositioned(false);
    requestAnimationFrame(() => {
      const launcher = [...document.querySelectorAll<HTMLElement>('[data-tour-launch]')].find(element => element.getClientRects().length);
      (launcher ?? document.querySelector<HTMLElement>('[data-tour-topic="menu"]'))?.focus({ preventScroll: true });
    });
  }

  if (!enabled || role === 'SUPERADMIN') return children;

  return <access.Provider value={() => go(0)}>
    {children}
    {step && <dialog ref={dialog} className={styles.overlay} aria-labelledby="tour-title" aria-describedby="tour-description"
      data-waiting={changingView || !positioned || undefined}
      onCancel={event => { event.preventDefault(); close(); }}
      onPointerMove={event => {
        if (event.pointerType !== 'mouse' || event.target !== event.currentTarget) return;
        const { clientX: x, clientY: y } = event;
        const match = [...document.querySelectorAll<HTMLElement>('[data-web-panel] [data-tour-topic]')].find(element => {
          if (!element.getClientRects().length) return false;
          const rect = element.getBoundingClientRect();
          return x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;
        });
        const topic = match?.dataset.tourTopic;
        setHint(topic && Object.hasOwn(topics, topic) ? topic as Topic : null);
      }}
      onPointerLeave={() => setHint(null)}>
      <div ref={highlight} className={styles.highlight} aria-hidden="true" />
      <article ref={bubble} className={styles.bubble}>
        <span ref={arrow} className={styles.arrow} aria-hidden="true" />
        <div className={styles.progress} aria-hidden="true"><i style={{ width: `${100 * (index! + 1) / steps.length}%` }} /></div>
        <header>
          <span>Paso {index! + 1} de {steps.length}</span>
          <button type="button" className={styles.dismiss} onClick={close} aria-label="Cerrar tour"><IconX size={21} /></button>
        </header>
        <div key={index} className={styles.copy}>
          <h2 id="tour-title" ref={title} tabIndex={-1}>{step.title}</h2>
          <p id="tour-description">{step.description}</p>
        </div>
        {hint && hint !== targetName && topics[hint] && <aside className={styles.hint}>
          <strong>{topics[hint].title}</strong><span>{topics[hint].description}</span>
        </aside>}
        <footer>
          <button type="button" className={styles.skip} onClick={close}>Omitir</button>
          {index! > 0 && <button type="button" className={styles.back} aria-label="Paso anterior" disabled={changingView} onClick={() => go(index! - 1)}>
            <IconArrowLeft size={18} aria-hidden="true" />
          </button>}
          <button type="button" className={styles.next} disabled={changingView} onClick={() => index! + 1 < steps.length ? go(index! + 1) : close()}>
            {index! + 1 < steps.length ? <>Siguiente <IconArrowRight size={18} aria-hidden="true" /></> : 'Terminar'}
          </button>
        </footer>
      </article>
    </dialog>}
  </access.Provider>;
}
