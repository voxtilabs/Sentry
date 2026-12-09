'use client';

import { useEffect, useId, useRef, useState } from 'react';
import Link, { useLinkStatus } from 'next/link';
import {
  IconActivity, IconAdjustments, IconBuilding, IconBuildingCommunity, IconCalendar,
  IconChartBar, IconClipboardCheck, IconDashboard, IconDeviceMobile, IconFingerprint, IconFileInvoice, IconBook2,
  IconMail, IconMapPin, IconMenu2, IconPalette, IconRoute, IconScale, IconUsers, IconX,
} from '@tabler/icons-react';

import { panelNavigation, panelLink, type PanelRole } from './panel-navigation';
import { StaffTourTrigger } from './staff-tour';
import styles from './panel-shell.module.css';

const icons = {
  facturacion: IconFileInvoice, clientes: IconBuildingCommunity,
  resumen: IconDashboard, visitas: IconClipboardCheck, informes: IconChartBar,
  envios: IconMail, correos: IconMail, personas: IconUsers, recintos: IconBuilding,
  reglas: IconAdjustments, marca: IconPalette, cumplimiento: IconScale,
  diagnostico: IconActivity, sesiones: IconDeviceMobile, planificacion: IconCalendar,
  'ronda-patron': IconRoute, terreno: IconFingerprint, IconFileInvoice, IconBook2, monitoreo: IconActivity,
  consentimiento: IconMapPin, guia: IconBook2, revisiones: IconClipboardCheck,
};

function NavigationFeedback() {
  const { pending } = useLinkStatus();
  return pending ? <span data-panel-navigating className={styles.linkPending} role="status" aria-label="Abriendo vista" /> : null;
}

export function PanelLinks({ role, activeView, siteId, centralSite, web, billingOnly, contractor, onNavigate }: {
  role: PanelRole; activeView: string; siteId?: string; centralSite?: boolean; web?: boolean; billingOnly?: boolean; contractor?: boolean; onNavigate?: () => void;
}) {
  const navigation = panelNavigation(role, web, contractor)
    .map(group => ({ ...group, items: group.items.filter(item => !web || item.view !== 'guia') }))
    .filter(group => group.items.length > 0);
  const groups = billingOnly ? navigation.flatMap(group => {
    const items = group.items.filter(item => item.view === 'facturacion');
    return items.length ? [{ ...group, collapsible: false, items }] : [];
  }) : navigation;
  return <nav aria-label="Navegación principal" className={styles.navigation}>
    {groups.map(group => {
      const links = group.items.map(item => {
        const Icon = role === 'SUPERADMIN' && item.view === 'resumen'
          ? IconBuildingCommunity : icons[item.view as keyof typeof icons] ?? IconDashboard;
        const href = panelLink(role, item.view, siteId, centralSite);
        const current = item.view === activeView ? 'page' : undefined;
        const label = <>
          <Icon size={19} stroke={1.6} aria-hidden="true" />
          <span>{item.label}</span>
        </>;
        return web
          ? <Link key={item.view} href={href} prefetch={false} aria-current={current} data-tour-topic={item.view} className={styles.navLink} onNavigate={onNavigate}>
              {label}<NavigationFeedback />
            </Link>
          : <a key={item.view} href={href} aria-current={current} className={styles.navLink} onClick={onNavigate}>{label}</a>;
      });
      return group.collapsible
        ? <details className={styles.navGroup} key={group.label}
            open={group.items.some(item => item.view === activeView) || undefined}>
          <summary className={styles.groupLabel}>{group.label}</summary>
          {links}
        </details>
        : <div className={styles.navGroup} key={group.label}>
          <span className={styles.groupLabel}>{group.label}</span>
          {links}
        </div>;
    })}
  </nav>;
}

export function PanelHelp({ role, activeView, siteId, centralSite, onNavigate }: {
  role: PanelRole; activeView: string; siteId?: string; centralSite?: boolean; onNavigate?: () => void;
}) {
  return <div className={styles.helpRail}>
    <span>Ayuda</span>
    <Link href={panelLink(role, 'guia', siteId, centralSite)} prefetch={false}
      className={styles.navLink} data-tour-topic="guia" aria-current={activeView === 'guia' ? 'page' : undefined} onNavigate={onNavigate}>
      <IconBook2 size={19} stroke={1.6} aria-hidden="true" /> Guía de uso
    </Link>
    <StaffTourTrigger onBeforeStart={onNavigate} />
  </div>;
}

/** Native dialog supplies focus trapping, Escape and focus return on mobile. */
export function PanelMenu({ role, activeView, siteId, centralSite, name, web, billingOnly, contractor }: {
  role: PanelRole; activeView: string; siteId?: string; centralSite?: boolean; name: string; web?: boolean; billingOnly?: boolean; contractor?: boolean;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const id = useId();
  useEffect(() => {
    const desktop = window.matchMedia('(min-width: 1024px)');
    const closeOnDesktop = () => { if (desktop.matches) dialog.current?.close(); };
    desktop.addEventListener('change', closeOnDesktop);
    return () => desktop.removeEventListener('change', closeOnDesktop);
  }, []);
  return <>
    <button ref={trigger} type="button" className={styles.menuButton}
      data-tour-topic="menu" aria-controls={id} aria-expanded={open} aria-label="Abrir menú de navegación"
      onClick={() => { dialog.current?.showModal(); setOpen(true); }}>
      <IconMenu2 size={20} stroke={1.7} aria-hidden="true" /> Menú
    </button>
    <dialog ref={dialog} id={id} className={styles.drawer} aria-labelledby={`${id}-heading`}
      onClose={() => { setOpen(false); trigger.current?.focus(); }}
      onClick={event => {
        if (event.target !== event.currentTarget) return;
        const box = event.currentTarget.getBoundingClientRect();
        if (event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom) dialog.current?.close();
      }}>
      <div className={styles.drawerHeading}>
        <strong id={`${id}-heading`}>{name}</strong>
        <button type="button" aria-label="Cerrar menú de navegación" onClick={() => dialog.current?.close()}>
          <IconX size={23} stroke={1.7} aria-hidden="true" />
        </button>
      </div>
      <PanelLinks role={role} activeView={activeView} siteId={siteId} centralSite={centralSite} web={web} billingOnly={billingOnly} contractor={contractor} onNavigate={() => dialog.current?.close()} />
      {web && !billingOnly && role !== 'SUPERADMIN' && <PanelHelp
        role={role} activeView={activeView} siteId={siteId} centralSite={centralSite} onNavigate={() => dialog.current?.close()} />}
    </dialog>
  </>;
}
