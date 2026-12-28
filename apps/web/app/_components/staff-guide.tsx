import Image from 'next/image';
import Link from 'next/link';
import type { ReactNode } from 'react';

import { staffViewQuery } from './panel-navigation';
import { StaffTourTrigger } from './staff-tour';
import styles from './staff-guide.module.css';

const tutorials = {
  clientes: 'Clientes e instalaciones',
  equipo: 'Guardias y acceso',
  'ronda-patron': 'Ronda patrón',
  visitas: 'Registro de visitas',
  informes: 'Informes y correos',
};

interface Illustration {
  file: string;
  alt: string;
  width: number;
  height: number;
}

function Tutorial({ id, children, illustrations, href, button }: {
  id: keyof typeof tutorials;
  children: ReactNode;
  illustrations?: Illustration[];
  href: string;
  button: string;
}) {
  return <section id={id} className={`management-card ${styles.tutorial}`} aria-labelledby={`titulo-${id}`}>
    <div className={styles.steps}>
      <h2 id={`titulo-${id}`}>{tutorials[id]}</h2>
      {children}
      <Link className="secondary-button" href={href} prefetch={false}>{button}</Link>
    </div>
    {illustrations?.length ? <div className={styles.images}>
      {illustrations.map(picture => <figure key={picture.file}>
        <a href={`/guia/${picture.file}.jpg`} aria-label={`Ampliar captura: ${picture.alt}`}>
          <Image src={`/guia/${picture.file}.jpg`} alt={picture.alt}
            width={picture.width} height={picture.height} unoptimized />
        </a>
      </figure>)}
    </div> : null}
  </section>;
}

export function StaffGuide({ supervisor, contractor, siteId }: {
  supervisor: boolean; contractor: boolean; siteId?: string;
}) {
  const panel = supervisor ? '/app/supervisor' : '/app/admin';
  const route = (view: string) => panel + staffViewQuery(view, supervisor ? siteId : undefined);
  return <div className="panel-view">
    <section className="management-card">
      <h2>Recorre el panel paso a paso</h2>
      <p>El tour señala los controles en las pantallas que usas a diario. Puedes avanzar, retroceder u omitirlo en cualquier momento.</p>
      <StaffTourTrigger variant="inline" />
    </section>
    <nav className={`management-card ${styles.index}`} aria-label="Tutoriales">
      {Object.entries(tutorials).filter(([id]) => id !== 'clientes' || contractor)
        .map(([id, title]) => <a key={id} href={`#${id}`}>{title}</a>)}
      <a href="#preguntas-frecuentes">Preguntas frecuentes</a>
    </nav>
    {contractor && <Tutorial id="clientes" href={route('clientes')} button="Ir a Clientes" illustrations={[
      { file: 'clientes', alt: 'Panel de Clientes con el botón Agregar cliente y las instalaciones de cada cliente', width: 868, height: 379 },
      { file: 'instalacion', alt: 'Formulario Nueva instalación con el selector de cliente e instalaciones propias', width: 346, height: 332 },
    ]}>
      <ol>
        <li>En <strong>Clientes</strong>, pulsa <strong>Agregar cliente</strong> y escribe su nombre. Repite el paso para los demás clientes.</li>
        <li>En <strong>Instalaciones</strong>, pulsa <strong>Nueva instalación</strong>. En el primer campo, elige el cliente al que pertenece o selecciona las instalaciones propias.</li>
        <li>Guarda el nombre y la dirección. Abre la instalación para consultar su código de acceso y configurar sus puntos.</li>
      </ol>
    </Tutorial>}
    <Tutorial id="equipo" href={route('personas')} button={supervisor ? 'Ir a Guardias' : 'Abrir gestión de guardias'} illustrations={
      contractor ? [{ file: 'guardias', alt: 'Detalle de una instalación con su listado de guardias y el botón Asignar a la instalación', width: 834, height: 250 }] : undefined
    }>
      <ol>
        {contractor ? <>
          <li>Crea a la persona en <strong>Guardias y acceso</strong> desde tu cuenta contratante.</li>
          <li>Abre la instalación y usa <strong>Asignar a la instalación</strong> para habilitar al guardia.</li>
          <li>Entrégale el código de esa instalación para que pueda seleccionar su nombre e iniciar turno en la app.</li>
        </> : supervisor ? <>
          <li>Abre <strong>Guardias</strong> y pulsa <strong>Agregar guardia</strong>.</li>
          <li>Si ves todos los recintos, elige el de destino en el formulario. Si ya elegiste uno en la cabecera, se usará ese recinto.</li>
          <li>Completa la ficha y pulsa <strong>Crear guardia</strong> para habilitarlo en el recinto.</li>
        </> : <>
          <li>Crea a la persona en <strong>Personas y acceso</strong> con el rol Guardia.</li>
          <li>En su ficha, marca los recintos autorizados para su turno. Consulta el código en el catálogo de recintos.</li>
        </>}
      </ol>
    </Tutorial>
    <Tutorial id="ronda-patron" href={route('ronda-patron')} button="Abrir Ronda patrón" illustrations={[
      { file: 'ronda-web', alt: 'Pantalla web de Ronda patrón con la indicación de usar Android para grabar', width: 868, height: 374 },
      { file: 'ronda-movil', alt: 'Vista móvil de Ronda patrón con el selector de ruta y el botón Iniciar ronda patrón', width: 390, height: 590 },
    ]}>
      <h3>Prepara la ruta en la web</h3>
      <ol>
        <li>Abre <strong>Ronda patrón</strong>. Puedes usar una ruta existente o preparar una nueva con sus puntos, etiquetas y tareas.</li>
        {(supervisor || contractor) && <li>{supervisor ? <>Si el recinto ya existe, selecciónalo en el encabezado de <strong>Ronda patrón</strong> para preparar su ruta.</>
          : <>Si la instalación ya existe, abre su detalle y entra en <strong>Ronda patrón</strong> para preparar su ruta.</>}</li>}
      </ol>
      <h3>Graba el recorrido en el celular</h3>
      <ol>
        <li>Abre la app SentryCore en un <strong>Android con GPS y NFC</strong>. En el acceso, selecciona <strong>Acceso de supervisores y administración</strong> e inicia sesión con la misma cuenta que usaste en la web.</li>
        {contractor && <li>Si la ruta pertenece a un cliente, elígelo en el selector <strong>Empresa</strong> del panel de la app antes de ir a Ronda patrón.</li>}
        <li>En <strong>Menú → Ronda patrón</strong>, selecciona la ruta, acepta el aviso de ubicación y toca <strong>Iniciar ronda patrón</strong>.</li>
        <li>Escanea las etiquetas NFC en el orden de los puntos. Al terminar, toca <strong>Finalizar ronda patrón</strong> y espera la confirmación de guardado.</li>
      </ol>
    </Tutorial>
    <Tutorial id="visitas" href={route('visitas')} button="Ir a Registro de visitas" illustrations={[
      { file: 'visitas', alt: 'Registro de visitas con la barra de búsqueda y los cuatro indicadores de ingresos y salidas', width: 868, height: 388 },
    ]}>
      <ol>
        <li>Elige el recinto que quieres consultar. El historial muestra los ingresos y las salidas registrados desde la app.</li>
        <li>Busca por nombre, RUN, patente, empresa de origen o destino. Puedes añadir una fecha y revisar las visitas sin salida registrada.</li>
      </ol>
    </Tutorial>
    <Tutorial id="informes" href={route('informes')} button="Ir a Informes">
      <ol>
        <li>Elige el recinto y el período. Abre la ronda para revisar el cumplimiento y la evidencia disponible.</li>
        <li>En <strong>Correos e informes</strong>, configura los destinatarios y la frecuencia de los resúmenes del recinto.</li>
      </ol>
    </Tutorial>
    <section id="preguntas-frecuentes" className="management-card">
      <h2>Preguntas frecuentes</h2>
      <details><summary>¿Cómo llego desde el Resumen a una ronda?</summary>
        <p>Pulsa <strong>Rondas</strong> o el estado que quieres revisar. Si el resumen abarca varias empresas, elige cuál abrir. Informes conservará el período y el estado seleccionados.</p>
      </details>
      <details><summary>¿Por qué no veo un recinto?</summary>
        <p>{supervisor ? 'Elige Todos mis recintos en el encabezado. Si la instalación sigue sin aparecer, pide al administrador que verifique tu asignación.' : 'Abre Recintos o Instalaciones y verifica a qué cliente pertenece. Revisa también las instalaciones propias.'}</p>
      </details>
      <details><summary>¿Qué hago si la ronda patrón aún no tiene puntos con ubicación?</summary>
        <p>Revisa que la app Android tenga permiso de ubicación precisa. Espera a que confirme la ubicación de cada punto y, antes de cerrar, revisa que todos los NFC se hayan registrado.</p>
      </details>
      <details><summary>¿Cómo encuentro una visita sin salida?</summary>
        <p>Abre Registro de visitas, elige el recinto y filtra por visitas que siguen dentro. Puedes combinar el filtro con una búsqueda por RUN o patente.</p>
      </details>
    </section>
  </div>;
}
