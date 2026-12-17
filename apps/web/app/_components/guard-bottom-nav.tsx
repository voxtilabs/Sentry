'use client';

import { useRouter } from 'next/navigation';
import { useId, useRef, useState, type ReactNode } from 'react';

type ItemGuardia =
  | { id: string; label: string; icon: IconoGuardia; active: boolean; onSelect: () => void; disabled?: boolean }
  | { id: string; label: string; icon: IconoGuardia; active: boolean; href: string };

type IconoGuardia = 'turno' | 'puntos' | 'novedad' | 'resumen' | 'sesiones';

export function GuardBottomNav({ items }: { items: readonly ItemGuardia[] }) {
  const router = useRouter();
  const menu = useRef<HTMLDialogElement>(null);
  const id = useId();
  const [abierto, setAbierto] = useState(false);

  return (
    <nav className="guardia-nav-inferior" aria-label="Navegación del turno">
      <button type="button" className="guardia-nav-circulo" aria-label="Abrir menú del turno"
        aria-haspopup="dialog" aria-expanded={abierto} aria-controls={id}
        onClick={() => {
          menu.current?.showModal();
          setAbierto(true);
        }}>
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 6h16M4 12h16M4 18h16" /></svg>
      </button>
      <dialog ref={menu} id={id} className="guardia-nav-dialogo" aria-label="Opciones del turno"
        onClose={() => setAbierto(false)}
        onClick={evento => { if (evento.target === evento.currentTarget) menu.current?.close(); }}>
        <div className="guardia-nav-superficie">
          {items.map(item => (
            <button
              aria-current={item.active ? 'page' : undefined}
              className={item.active ? 'guardia-nav-item activo' : 'guardia-nav-item'}
              disabled={'disabled' in item && item.disabled}
              key={item.id}
              onClick={() => {
                menu.current?.close();
                if ('href' in item) {
                  router.push(item.href, { scroll: true });
                  volverAlInicio({ top: 0, behavior: 'instant' });
                } else item.onSelect();
              }}
              type="button"
            >
              <Contenido icon={item.icon} label={item.label} />
            </button>
          ))}
        </div>
        <button className="guardia-nav-circulo" type="button" aria-label="Cerrar menú del turno"
          onClick={() => menu.current?.close()}>
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18" /></svg>
        </button>
      </dialog>
    </nav>
  );
}

function Contenido({ icon, label }: { icon: IconoGuardia; label: string }): ReactNode {
  return (
    <>
      <span className="guardia-nav-icono" aria-hidden="true"><Icono name={icon} /></span>
      <span>{label}</span>
    </>
  );
}

function Icono({ name }: { name: IconoGuardia }) {
  if (name === 'turno') {
    return <svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="8.5" /><path d="M12 7.5V12l3 2" /></svg>;
  }
  if (name === 'puntos') {
    return <svg viewBox="0 0 24 24"><circle cx="6" cy="6" r="2" /><circle cx="18" cy="18" r="2" /><path d="M7.5 7.5c3 2.5 6 1.5 7.5 4s-.5 4-1.5 4.5" /></svg>;
  }
  if (name === 'novedad') {
    return <svg viewBox="0 0 24 24"><path d="M6 5.5h12a1.5 1.5 0 0 1 1.5 1.5v8a1.5 1.5 0 0 1-1.5 1.5h-6l-4.5 3v-3H6A1.5 1.5 0 0 1 4.5 15V7A1.5 1.5 0 0 1 6 5.5Z" /><path d="M8 9h8M8 12.5h5" /></svg>;
  }
  if (name === 'sesiones') {
    return <svg viewBox="0 0 24 24"><rect x="6.5" y="3.5" width="11" height="17" rx="2" /><path d="M10 17.5h4" /></svg>;
  }
  return <svg viewBox="0 0 24 24"><path d="M7 4.5h10v15H7z" /><path d="M9.5 8h5M9.5 11.5h5M9.5 15h3" /></svg>;
}

export function volverAlInicio(options: ScrollToOptions) {
  const shell = document.querySelector<HTMLElement>('.dashboard-shell[data-role="GUARDIA"]');
  if (shell && shell.scrollHeight > shell.clientHeight) shell.scrollTo(options);
  else window.scrollTo(options);
}
