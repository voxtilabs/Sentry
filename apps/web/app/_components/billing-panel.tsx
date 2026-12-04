'use client';

import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { IconCreditCard, IconDownload, IconFileInvoice } from '@tabler/icons-react';
import { operationError, operationRequest } from './operations-client';
import styles from './billing-panel.module.css';

type Profile = Record<'rut' | 'legalName' | 'activity' | 'address' | 'commune' | 'city' | 'email', string>;
interface Invoice {
  id: string;
  paid_at: string;
  access_until: string;
  payment_status: 'approved' | 'refunded' | 'charged_back';
  net_clp: number;
  vat_clp: number;
  tax_folio: string | null;
}
interface Overview {
  profile: Profile | null;
  usage: { sites: number; supervisors: number };
  checkoutEnabled: boolean;
  trialEndsAt: string | null;
  subscription: {
    state: string; sites: number; extraSupervisors: number; whiteLabel: boolean;
    net: number; vat: number; checkoutReady: boolean;
  } | null;
  invoices: Invoice[];
}
const profileFields = [
  ['rut', 'RUT', 16], ['legalName', 'Razón social', 100], ['activity', 'Giro', 80],
  ['address', 'Dirección tributaria', 120], ['commune', 'Comuna', 50], ['city', 'Ciudad', 50],
  ['email', 'Correo de facturación', 254],
] as const;
const emptyProfile: Profile = {rut:'',legalName:'',activity:'',address:'',commune:'',city:'',email:''};
const clp = new Intl.NumberFormat('es-CL', { style: 'currency', currency: 'CLP' });
const date = new Intl.DateTimeFormat('es-CL', { dateStyle: 'medium', timeZone: 'America/Santiago' });
const states: Record<string, string> = {
  creating: 'Preparando suscripción', pending: 'Pendiente de autorización', authorized: 'Renovación autorizada',
  paused: 'En pausa', cancelled: 'Sin renovación', failed: 'Solicitud rechazada',
};

export function BillingPanel({ apiUrl }: { apiUrl: string }) {
  const api = apiUrl + '/billing';
  const [data, setData] = useState<Overview>();
  const [profile, setProfile] = useState<Profile>();
  const [profileDraft, setProfileDraft] = useState<Profile>(emptyProfile);
  const [profileSaving, setProfileSaving] = useState(false);
  const [profileFeedback, setProfileFeedback] = useState<{text:string;error?:boolean}>();
  const [sites, setSites] = useState(1);
  const [extra, setExtra] = useState(0);
  const [brand, setBrand] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const refresh = useCallback(async () => {
    const loaded = await operationRequest<Overview>(api, 'GET');
    setData(loaded);
    setProfile(loaded.profile ?? undefined);
    setProfileDraft(loaded.profile ?? emptyProfile);
    setSites(loaded.subscription?.sites ?? Math.max(1, loaded.usage.sites));
    setExtra(loaded.subscription?.extraSupervisors ?? Math.max(0, loaded.usage.supervisors - Math.max(1, loaded.usage.sites)));
    setBrand(loaded.subscription?.whiteLabel ?? false);
  }, [api]);

  useEffect(() => { void refresh().catch(cause => setError(operationError(cause))); }, [refresh]);

  async function act(operation: () => Promise<void>) {
    setBusy(true);
    setMessage('');
    setError('');
    try { await operation(); }
    catch (cause) { setError(operationError(cause)); }
    finally { setBusy(false); }
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || profileSaving) return;
    setProfileSaving(true);
    setBusy(true);
    setProfileFeedback(undefined);
    try {
      const saved = await operationRequest<Profile>(api + '/profile', 'PUT', profileDraft);
      setProfile(saved);
      setProfileDraft(saved);
      setProfileFeedback({text:'Datos tributarios guardados.'});
    } catch (cause) {
      setProfileFeedback({text:operationError(cause),error:true});
    } finally {
      setBusy(false);
      setProfileSaving(false);
    }
  }

  function subscribe(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void act(async () => {
      const { url } = await operationRequest<{ url: string }>(api + '/subscription', 'POST', { sites, extraSupervisors: extra, whiteLabel: brand });
      window.location.assign(url);
    });
  }

  async function cancel() {
    if (!window.confirm('¿Cancelar la renovación mensual? El acceso de un período ya pagado se conserva hasta su vencimiento.')) return;
    await act(async () => {
      await operationRequest(api + '/subscription/cancel', 'POST');
      await refresh();
      setMessage('Renovación cancelada.');
    });
  }

  if (!data) return <section className={styles.state} aria-live="polite">{error || 'Cargando facturación…'}</section>;
  const subscription = data.subscription;
  const ongoing = subscription && !['cancelled', 'failed'].includes(subscription.state);
  const paidUntil = data.invoices.filter(row => row.payment_status === 'approved')
    .map(row => row.access_until).sort().at(-1);
  const currentlyPaid = paidUntil && Date.parse(paidUntil) > Date.now();
  const net = ongoing ? subscription.net : 15_000 * (sites + extra + Number(brand));
  const vat = ongoing ? subscription.vat : Math.round(net * .19);
  const trialActive = data.trialEndsAt && Date.parse(data.trialEndsAt) > Date.now();

  return <div className={styles.layout}>
    <section className={styles.sheet}>
      <header className={styles.heading}><IconCreditCard size={21} aria-hidden="true" /><div>
        <h2>Suscripción</h2>
        <p>{currentlyPaid ? 'Acceso pagado hasta ' + date.format(new Date(paidUntil))
          : trialActive ? 'Prueba activa hasta ' + date.format(new Date(data.trialEndsAt!))
          : data.trialEndsAt ? 'Prueba finalizada' : 'Cobro mensual en pesos chilenos'}</p>
      </div></header>
      {subscription && <p className={styles.state}>{states[subscription.state] ?? subscription.state}</p>}
      <form onSubmit={subscribe} className={styles.form}>
        <div className={styles.fields}>
          <label>Recintos <input required type="number" min={Math.max(1,data.usage.sites)} max={1000} value={sites}
            disabled={!!ongoing} onChange={event => setSites(event.currentTarget.valueAsNumber || 0)} /></label>
          <label>Supervisores adicionales <input required type="number" min={Math.max(0,data.usage.supervisors-sites)}
            max={1000} value={extra} disabled={!!ongoing} onChange={event => setExtra(event.currentTarget.valueAsNumber || 0)} /></label>
        </div>
        <label className={styles.check}><input type="checkbox" checked={brand} disabled={!!ongoing}
          onChange={event => setBrand(event.currentTarget.checked)} /> Agregar marca blanca</label>
        <p className={styles.note}>Cada recinto incluye un supervisor. Cada unidad y la marca blanca cuestan $15.000 CLP netos al mes.</p>
        <dl className={styles.price}>
          <div><dt>Neto</dt><dd>{clp.format(net)}</dd></div>
          <div><dt>IVA (19%)</dt><dd>{clp.format(vat)}</dd></div>
          <div><dt>Total mensual</dt><dd>{clp.format(net + vat)}</dd></div>
        </dl>
        {(!ongoing || subscription?.state === 'creating' || subscription?.checkoutReady) && <button className="primary-button"
          disabled={busy || !data.checkoutEnabled || !profile || (!!currentlyPaid && !ongoing)}>
          {subscription?.state === 'pending' || subscription?.state === 'creating' ? 'Continuar a Mercado Pago' : 'Suscribirme con Mercado Pago'}
        </button>}
        {ongoing && <button type="button" className="secondary-button" disabled={busy} onClick={() => void cancel()}>
          {subscription.state === 'pending' ? 'Cancelar solicitud' : 'Cancelar renovación'}
        </button>}
        {!data.checkoutEnabled && <p className={styles.note}>El pago en línea todavía no está habilitado.</p>}
        {!profile && <p className={styles.note}>Guarda los datos tributarios para continuar.</p>}
      </form>
      <button type="button" className="secondary-button" disabled={busy}
        onClick={() => void act(async () => {
          if (subscription) await operationRequest(api + '/subscription/sync', 'POST');
          await refresh();
        })}>Actualizar estado</button>
    </section>

    <section className={styles.sheet}>
      <header className={styles.heading}><IconFileInvoice size={21} aria-hidden="true" /><div>
        <h2>Datos tributarios</h2><p>Se usarán para las próximas facturas.</p>
      </div></header>
      <form onSubmit={save} className={styles.form}>
        <div className={styles.fields}>
          {profileFields.map(([field,label,max]) => <label key={field}>{label}
            <input required name={field} type={field === 'email' ? 'email' : 'text'}
              placeholder={field === 'rut' ? '12.345.678-5' : undefined} maxLength={max} value={profileDraft[field]} disabled={profileSaving}
              onChange={event => {
                const value = event.currentTarget.value;
                setProfileDraft(previous => ({...previous,[field]:value}));
                setProfileFeedback(undefined);
              }} />
          </label>)}
        </div>
        <button className="primary-button" disabled={busy}>{profileSaving ? 'Guardando…' : 'Guardar datos tributarios'}</button>
        {profileFeedback && <p className={styles.notice} role={profileFeedback.error ? 'alert' : 'status'}>{profileFeedback.text}</p>}
      </form>
    </section>

    {(message || error) && <p className={styles.notice} role={error ? 'alert' : 'status'}>{error || message}</p>}

    <section className={`${styles.sheet} ${styles.wide}`}>
      <header className={styles.heading}><IconFileInvoice size={21} aria-hidden="true" /><div>
        <h2>Facturas y cobros</h2><p>Descarga el PDF después de su emisión en el SII.</p>
      </div></header>
      {data.invoices.length ? <div className={styles.tableWrap}><table>
        <thead><tr><th>Fecha</th><th>Total</th><th>Estado</th><th>Documento</th></tr></thead>
        <tbody>{data.invoices.map(row => <tr key={row.id}>
          <td>{date.format(new Date(row.paid_at))}</td><td>{clp.format(row.net_clp + row.vat_clp)}</td>
          <td>{row.payment_status === 'approved' ? 'Pagado' : row.payment_status === 'refunded' ? 'Reembolsado' : 'Contracargo'}</td>
          <td>{row.tax_folio ? <a className={styles.download} href={`${api}/documents/${row.id}`}>
            <IconDownload size={16} aria-hidden="true" /> Folio {row.tax_folio}
          </a> : row.payment_status === 'approved' ? 'Pendiente de emisión' : 'Sin documento'}</td>
        </tr>)}</tbody>
      </table></div> : <p className={styles.note}>Aún no hay cobros registrados.</p>}
    </section>
  </div>;
}

interface Connector { keyAvailable: boolean; connected: boolean; enabled: boolean }
interface DocumentRow {
  id: string; company: string; profile: Profile; amount: number; paid_at: string;
  payment_status: string; tax_folio: string | null; notified_at: string | null;
}

export function BillingPlatformPanel({ apiUrl }: { apiUrl: string }) {
  const api = apiUrl + '/platform/billing';
  const [connector, setConnector] = useState<Connector>();
  const [documents, setDocuments] = useState<DocumentRow[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const load = useCallback(async () => {
    const [config, rows] = await Promise.all([
      operationRequest<Connector>(api + '/connector', 'GET'),
      operationRequest<DocumentRow[]>(api + '/documents', 'GET'),
    ]);
    setConnector(config);
    setDocuments(rows);
  }, [api]);

  useEffect(() => { void load().catch(cause => setError(operationError(cause))); }, [load]);

  async function action(operation: () => Promise<void>) {
    setBusy(true);
    setError('');
    setMessage('');
    try { await operation(); }
    catch (cause) { setError(operationError(cause)); }
    finally { setBusy(false); }
  }

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const values = new FormData(form);
    const accessToken = values.get('accessToken');
    const signingSecret = values.get('signingSecret');
    const enabled = values.has('enabled');
    if (enabled && !connector?.enabled && !window.confirm('¿Habilitar suscripciones con cobros reales en Mercado Pago?')) return;
    void action(async () => {
      setConnector(await operationRequest<Connector>(api + '/connector', 'PUT', {
        ...(accessToken ? { accessToken } : {}), ...(signingSecret ? { signingSecret } : {}), enabled,
      }));
      for (const input of form.querySelectorAll<HTMLInputElement>('input[type=password]')) input.value = '';
      setMessage('Configuración guardada.');
    });
  }

  function upload(event: FormEvent<HTMLFormElement>, row: DocumentRow) {
    event.preventDefault();
    const body = new FormData(event.currentTarget);
    void action(async () => {
      const response = await fetch(api + '/documents/' + row.id, { method: 'POST', credentials: 'include', body });
      const result = await response.json() as { queued?: boolean; message?: string };
      if (!response.ok) throw new Error(result.message ?? 'No pudimos publicar la factura.');
      await load();
      setMessage(result.queued ? 'Factura publicada. Aviso encolado.' : 'Factura publicada. El aviso se puede reintentar.');
    });
  }

  async function notify(row: DocumentRow) {
    await action(async () => {
      const result = await operationRequest<{ queued: boolean }>(api + '/documents/' + row.id + '/notify', 'POST');
      await load();
      setMessage(result.queued ? 'Aviso encolado.' : 'El aviso no se encoló. Revisa el correo de facturación.');
    });
  }

  return <div className={styles.layout}>
    <section className={`${styles.sheet} ${styles.wide}`}>
      <header className={styles.heading}><IconCreditCard size={21} aria-hidden="true" /><div>
        <h2>Mercado Pago</h2><p>{connector ? connector.connected ? 'Conector configurado' : 'Pendiente de conectar' : 'Cargando configuración…'}</p>
      </div></header>
      <p className={styles.note}>Registra esta URL en Webhooks de tu aplicación de Mercado Pago. Habilita los eventos de planes y suscripciones y de pagos.</p>
      <input className={styles.url} aria-label="URL de webhook" readOnly
        value={new URL(apiUrl, typeof window === 'undefined' ? 'https://sentrycore.voxtilabs.cl' : window.location.origin).href + '/billing/webhooks/mercado-pago'} />
      {connector && !connector.keyAvailable && <p role="status">Falta la clave de cifrado de facturación en el entorno del servidor.</p>}
      {connector && <form className={styles.form} onSubmit={save} key={String(connector.enabled) + String(connector.connected)}>
        <div className={styles.fields}>
          <label>Access Token <input type="password" name="accessToken" autoComplete="new-password" maxLength={256} required={!connector.connected} /></label>
          <label>Firma secreta de Webhooks <input type="password" name="signingSecret" autoComplete="new-password" maxLength={256} required={!connector.connected} /></label>
        </div>
        <label className={styles.check}><input type="checkbox" name="enabled" defaultChecked={connector.enabled} /> Habilitar suscripciones con cobros reales</label>
        <button className="primary-button" disabled={busy || !connector.keyAvailable}>Guardar conector</button>
      </form>}
    </section>

    {(error || message) && <p className={styles.notice} role={error ? 'alert' : 'status'}>{error || message}</p>}

    <section className={`${styles.sheet} ${styles.wide}`}>
      <header className={styles.heading}><IconFileInvoice size={21} aria-hidden="true" /><div>
        <h2>Facturas del SII</h2><p>Emite el DTE en el Facturador Gratuito y registra el folio y el PDF aquí.</p>
      </div></header>
      <a href="https://www.sii.cl/factura_electronica/factura_sii.htm" target="_blank" rel="noopener noreferrer">Abrir Facturador Gratuito del SII</a>
      {!documents.length && <p className={styles.note}>Aún no hay documentos pendientes ni publicados.</p>}
      <div className={styles.ledger}>{documents.map(row => <details key={row.id}>
        <summary><strong>{row.company}</strong><span>{clp.format(row.amount)} · {date.format(new Date(row.paid_at))}
          {' · '}{row.tax_folio ? 'Folio ' + row.tax_folio : row.payment_status === 'approved' ? 'Pendiente de emisión' : 'Cobro revertido'}</span></summary>
        <dl className={styles.profile}>{profileFields.map(([name,label]) => <div key={name}>
          <dt>{label}</dt><dd>{row.profile[name]}</dd>
        </div>)}</dl>
        {row.payment_status === 'approved' && !row.tax_folio && <form className={styles.form} onSubmit={event => upload(event,row)}>
          <div className={styles.fields}>
            <label>Folio del SII <input name="folio" inputMode="numeric" pattern="[1-9][0-9]{0,12}" required /></label>
            <label>Factura PDF <input name="document" type="file" accept="application/pdf" required /></label>
          </div>
          <button className="primary-button" disabled={busy}>Publicar y avisar al cliente</button>
        </form>}
        {row.tax_folio && (row.notified_at ? <p className={styles.note}>Aviso encolado.</p> :
          <button type="button" className="secondary-button" disabled={busy}
            onClick={() => void notify(row)}>Reintentar aviso</button>)}
      </details>)}</div>
    </section>
  </div>;
}
