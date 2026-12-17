'use client';

import { useEffect, useState } from 'react';
import { GuardEventForm } from './guard-event-form';
import { PanicoPanel } from './panico-panel';
import { useGuardBridge } from './use-guard-bridge';
import { enviarNovedad, iniciarAutoSync, pedirApi, suscribirVeredictos, type Criticidad } from './guard-outbox';
import { borrarFoto, fijarServerId, guardarFoto, listarPendientes } from './guard-photo-store';
import { subirFotoPersistida } from './guard-evidence-upload';
import { procesarFoto } from './guard-photo';
import { nuevoUuid } from './guard-storage';

interface Entry {
  id: string; criticality: Criticidad; text?: string | null; siteName: string;
  receivedAt: string; reportedAt?: string | null; timezone: string;
}

export function GuardBookHistory({ apiUrl, update = 0 }: { apiUrl: string; update?: number }) {
  const [entries, setEntries] = useState<Entry[]>();
  const [unavailable, setUnavailable] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    const load = () => {
      void pedirApi(apiUrl, '/guard/events', { signal: controller.signal }).then(async response => {
        if (!response.ok) throw new Error('Libro no disponible');
        setEntries(await response.json() as Entry[]);
        setUnavailable(false);
      }).catch(() => { if (!controller.signal.aborted) setUnavailable(true); });
    };
    load();
    window.addEventListener('online', load);
    const stop = suscribirVeredictos(results => { if (results.some(result => result.status !== 'rechazado')) load(); });
    return () => { controller.abort(); stop(); window.removeEventListener('online', load); };
  }, [apiUrl, update]);

  return <section className="guardia-novedades">
    <h2>Libro de novedades</h2>
    {unavailable && <p role="status">El historial se actualizará cuando vuelva la conexión.</p>}
    {!unavailable && entries?.length === 0 && <p>Aún no has registrado novedades.</p>}
    {entries?.length ? <ul>{entries.map(entry => {
      const timestamp = entry.reportedAt ?? entry.receivedAt;
      return <li key={entry.id}><strong>{entry.siteName}</strong> · <time dateTime={timestamp}>
        {new Intl.DateTimeFormat('es-CL', { timeZone: entry.timezone, dateStyle: 'short', timeStyle: 'short', hourCycle: 'h23' })
          .format(new Date(timestamp))}
      </time><p>{entry.text ?? 'Alerta de pánico'}</p></li>;
    })}</ul> : null}
  </section>;
}

export function GuardBook({ apiUrl, recoveryScope }: { apiUrl: string; recoveryScope?: string }) {
  const bridge = useGuardBridge(apiUrl);
  const [sending, setSending] = useState(false);
  const [message, setMessage] = useState('');
  const [update, setUpdate] = useState(0);

  useEffect(() => {
    const retry = () => {
      void listarPendientes().then(async photos => {
        for (const photo of photos) if (photo.destino === 'evento' && photo.serverId) {
          await subirFotoPersistida(apiUrl, photo.clientEventId, photo.serverId);
        }
      }).catch(() => undefined);
    };
    retry();
    window.addEventListener('online', retry);
    const stopSync = iniciarAutoSync(apiUrl, recoveryScope);
    const stopVerdicts = suscribirVeredictos(results => {
      for (const result of results) if (result.status !== 'rechazado' && result.serverId) {
        void fijarServerId(result.clientId, result.serverId).then(retry).catch(() => undefined);
      }
    });
    return () => { stopSync(); stopVerdicts(); window.removeEventListener('online', retry); };
  }, [apiUrl, recoveryScope]);

  async function report(input: { criticidad: Criticidad; texto: string; foto?: File }) {
    setSending(true);
    setMessage('');
    const clientEventId = nuevoUuid();
    const reportedAt = new Date().toISOString();
    try {
      if (input.foto) await guardarFoto(clientEventId, await procesarFoto(input.foto), reportedAt, null, 'evento');
      const result = await enviarNovedad(apiUrl, { clientEventId, reportedAt, criticality: input.criticidad, text: input.texto }, recoveryScope);
      if (result.clase === 'rechazado') {
        if (!result.conservarEvidencia) await borrarFoto(clientEventId);
        setMessage(result.mensaje);
      } else if (result.clase === 'encolado') {
        setMessage('Novedad guardada.');
      } else {
        setMessage('Novedad registrada.');
        setUpdate(current => current + 1);
        if (input.foto && result.respuesta.id) {
          const id = result.respuesta.id;
          await fijarServerId(clientEventId, id);
          void subirFotoPersistida(apiUrl, clientEventId, id).catch(() => undefined);
        }
      }
    } catch {
      setMessage('No se pudo guardar la novedad. Revisa la conexión o el espacio del teléfono y vuelve a intentarlo.');
    } finally {
      setSending(false);
    }
  }

  return <>
    <GuardEventForm onReportar={input => void report(input)} enviando={sending}
      {...(message ? { mensaje: message } : {})}
      {...(bridge.fase === 'listo' ? { pedirPermisoCamara: bridge.pedirPermiso } : {})} />
    <GuardBookHistory apiUrl={apiUrl} update={update} />
    <PanicoPanel apiUrl={apiUrl} recoveryScope={recoveryScope} />
  </>;
}
