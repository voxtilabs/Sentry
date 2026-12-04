'use client';

import { useRef, useState, type FormEvent } from 'react';

export interface ReferenceFix { latitude: number; longitude: number; accuracyM: number }
interface Point { name: string; uid: string; requiresPhoto?: boolean; fix?: ReferenceFix }
interface SetupInput {
  setupId: string; name: string; branchName: string; address: string;
  routeName: string; estimatedDurationMin: number; points: Point[];
}

export function ReferenceSetup({ readTag, create }: {
  readTag?: () => Promise<{ uid: string; fix?: ReferenceFix }>;
  create: (values: SetupInput) => Promise<void>;
}) {
  const [points, setPoints] = useState<Point[]>([{name:'',uid:''},{name:'',uid:''}]);
  const [busy, setBusy] = useState(false);
  const [scanningPoint, setScanningPoint] = useState<number | null>(null);
  const [error, setError] = useState('');
  const setupId = useRef<string | undefined>(undefined);
  const set = <K extends keyof Point>(index: number, field: K, value: Point[K]) =>
    setPoints(previous => previous.map((point,i) => i===index ? { ...point, [field]: value } : point));

  async function scan(index: number) {
    if (!readTag || busy) return;
    setBusy(true);
    setScanningPoint(index);
    setError('');
    try {
      const {uid,fix} = await readTag();
      if (points.some((point,i) => point.uid===uid && i!==index)) throw new Error('Esta etiqueta ya está asignada a otro punto de la ruta.');
      setPoints(previous => previous.map((point,i) => i===index ? {...point,uid,fix} : point));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'No pudimos leer la etiqueta.');
    } finally { setBusy(false); setScanningPoint(null); }
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const form = new FormData(event.currentTarget);
    const name = (field: string) => String(form.get(field)).trim();
    setupId.current ??= crypto.randomUUID();
    setBusy(true);
    setError('');
    try {
      await create({ setupId: setupId.current, name: name('siteName'), branchName: name('branchName'),
        address: name('address'), routeName: name('routeName'), estimatedDurationMin: Number(form.get('duration')),
        points: points.map(point => ({ name: point.name.trim(), uid: point.uid.toUpperCase(),
          requiresPhoto: point.requiresPhoto ?? false, ...(point.fix ? {fix:point.fix} : {}) })) });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'No pudimos guardar la ruta.');
    } finally { setBusy(false); }
  }

  return <form className="management-form" onSubmit={event => void submit(event)}>
    <fieldset>
      <legend>Recinto</legend>
      <label>Nombre<input name="siteName" required minLength={2} maxLength={120}/></label>
      <label>Sucursal<input name="branchName" required minLength={2} maxLength={100}/></label>
      <label>Dirección<input name="address" required minLength={3} maxLength={240}/></label>
    </fieldset>
    <fieldset>
      <legend>Ruta</legend>
      <label>Nombre de la ruta<input name="routeName" required minLength={2} maxLength={120}/></label>
      <label>Duración estimada (minutos)<input name="duration" type="number" required min={5} max={240} defaultValue={45}/></label>
    </fieldset>
    <fieldset>
      <legend>Puntos en orden de recorrido</legend>
      {readTag && <p className="form-note">Al leer el NFC se toma la ubicación del punto. Mantén el teléfono junto a la etiqueta hasta ver la precisión del GPS.</p>}
      {points.map((point,index) => <div key={index} className="reference-setup-point">
        <label>Punto {index+1}<input value={point.name} onChange={event => set(index,'name',event.target.value)}
          required minLength={2} maxLength={120} /></label>
        <label>Etiqueta NFC del punto {index+1}<input value={point.uid} onChange={event => {
          const uid=event.target.value.replace(/[^a-fA-F0-9]/g,'').toUpperCase();
          setPoints(previous=>previous.map((current,i)=>i===index && current.uid!==uid ? {...current,uid,fix:undefined} : current));
        }}
          required maxLength={20} pattern="([A-F0-9]{8}|[A-F0-9]{14}|[A-F0-9]{20})" /></label>
        <label><input type="checkbox" checked={point.requiresPhoto ?? false} onChange={event=>set(index,'requiresPhoto',event.target.checked)} /> Requerir foto durante la ronda</label>
        <div className="row-actions">
          {readTag && <button type="button" className="secondary-button" disabled={busy}
            onClick={() => void scan(index)}>{scanningPoint===index ? 'Leyendo NFC y GPS…' : point.uid ? 'Volver a leer NFC' : 'Leer NFC'}</button>}
          {points.length>2 && <button type="button" className="text-button" disabled={busy}
            onClick={() => setPoints(previous => previous.filter((_,i)=>i!==index))}>Quitar punto</button>}
        </div>
        {point.uid && <p className="form-note" role="status">{point.fix
          ? `Ubicación medida · precisión ±${point.fix.accuracyM.toFixed(1)} m`
          : 'Etiqueta vinculada · ubicación pendiente. Vuelve a leerla o mídela al grabar la ronda.'}</p>}
      </div>)}
      {points.length<50 && <button type="button" className="secondary-button" disabled={busy}
        onClick={() => setPoints(previous => [...previous,{name:'',uid:''}])}>Agregar punto</button>}
    </fieldset>
    <button type="submit" className="primary-button" disabled={busy || points.some(point => !point.uid)}>
      {busy ? 'Procesando…' : 'Crear recinto y ruta'}
    </button>
    {error && <p role="alert">{error}</p>}
  </form>;
}
