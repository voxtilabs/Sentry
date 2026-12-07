'use client';

import { useRef, useState, type FormEvent } from 'react';

export interface ReferenceFix { latitude: number; longitude: number; accuracyM: number }
interface PointTask { label: string; responseType: 'si_no' | 'texto' | 'foto'; requiresPhoto: boolean }
interface PointInput { name: string; uid: string; fix?: ReferenceFix; tasks?: PointTask[] }
interface Point extends Omit<PointInput, 'tasks'> { id: number; tasks: Array<PointTask & { id: number }> }
interface SetupInput {
  setupId: string; siteId?: string; name: string; branchName: string; address: string;
  routeName: string; estimatedDurationMin: number; points: PointInput[];
}

const emptyPoint = (id: number): Point => ({ id, name: '', uid: '', tasks: [] });

export interface ReferenceSetupSite {
  id: string; name: string; branch_name: string; address: string;
}

export function ReferenceSetup({ readTag, measureFix, create, site }: {
  readTag?: () => Promise<{ uid: string; fix?: ReferenceFix }>;
  measureFix?: () => Promise<ReferenceFix>;
  create: (values: SetupInput) => Promise<void>;
  site?: ReferenceSetupSite;
}) {
  const [points, setPoints] = useState<Point[]>([emptyPoint(1), emptyPoint(2)]);
  const [action, setAction] = useState<{ id: number; kind: 'nfc' | 'gps' } | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<{ message: string; pointId?: number } | null>(null);
  const nextId = useRef(3);
  const busy = saving || action !== null;
  const inFlight = useRef(false);
  const setupId = useRef<string | undefined>(undefined);
  const patch = (id: number, fields: Partial<Point>) =>
    setPoints(previous => previous.map(point => point.id === id ? { ...point, ...fields } : point));
  const updateTask = (point: Point, taskId: number, fields: Partial<PointTask>) =>
    patch(point.id, { tasks: point.tasks.map(task => task.id === taskId ? { ...task, ...fields } : task) });
  const items = points.reduce((total, point) => total + point.tasks.length, 0);

  async function capture(point: Point, kind: 'nfc' | 'gps') {
    if (inFlight.current) return;
    inFlight.current = true;
    setAction({ id: point.id, kind });
    setError(null);
    try {
      if (kind === 'gps' && measureFix) {
        patch(point.id, { fix: await measureFix() });
      } else if (kind === 'nfc' && readTag) {
        const { uid: tag, fix } = await readTag();
        const uid = tag.toUpperCase();
        if (points.some(other => other.uid === uid && other.id !== point.id)) {
          throw new Error('Esta etiqueta ya está asignada a otro punto de la ruta.');
        }
        patch(point.id, { uid, fix: fix ?? (point.uid === uid ? point.fix : undefined) });
      }
    } catch (cause) {
      setError({ pointId: point.id, message: cause instanceof Error ? cause.message : 'No pudimos completar la medición.' });
    } finally {
      inFlight.current = false;
      setAction(null);
    }
  }

  const locationsPending = Boolean(measureFix && points.some(point => !point.fix));

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (inFlight.current) return;
    const submitter = (event.nativeEvent as SubmitEvent).submitter as HTMLButtonElement | null;
    if (locationsPending && submitter?.value !== 'measure-later') {
      setError({ message: 'Mide los puntos pendientes o elige «Guardar y medir durante la ronda patrón».' });
      return;
    }
    const form = new FormData(event.currentTarget);
    const name = (field: string) => String(form.get(field)).trim();
    setupId.current ??= crypto.randomUUID();
    inFlight.current = true;
    setSaving(true);
    setError(null);
    try {
      const location = site
        ? { siteId: site.id, name: site.name, branchName: site.branch_name, address: site.address }
        : { name: name('siteName'), branchName: name('branchName'), address: name('address') };
      await create({ setupId: setupId.current, ...location, routeName: name('routeName'), estimatedDurationMin: Number(form.get('duration')),
        points: points.map(point => ({ name: point.name.trim(), uid: point.uid,
          ...(point.fix ? { fix: point.fix } : {}),
          ...(point.tasks.length ? { tasks: point.tasks.map(({ label, responseType, requiresPhoto }) =>
            ({ label: label.trim(), responseType, requiresPhoto: responseType === 'foto' || requiresPhoto })) } : {}) })) });
    } catch (cause) {
      setError({ message: cause instanceof Error ? cause.message : 'No pudimos guardar la ruta.' });
    } finally {
      inFlight.current = false;
      setSaving(false);
    }
  }

  return <form className="management-form" onSubmit={event => void submit(event)}>
    {site ? <p>Instalación: <strong>{site.name}</strong></p> : <fieldset disabled={busy}>
      <legend>Recinto</legend>
      <label>Nombre<input name="siteName" required minLength={2} maxLength={120} /></label>
      <label>Sucursal<input name="branchName" required minLength={2} maxLength={100} /></label>
      <label>Dirección<input name="address" required minLength={3} maxLength={240} /></label>
    </fieldset>}
    <fieldset disabled={busy}>
      <legend>Ruta</legend>
      <label>Nombre de la ruta<input name="routeName" required minLength={2} maxLength={120} /></label>
      <label>Duración estimada (minutos)<input name="duration" type="number" required min={5} max={240} defaultValue={45} /></label>
    </fieldset>
    <fieldset disabled={busy}>
      <legend>Puntos en orden de recorrido</legend>
      {readTag && <p className="form-note">Lee la etiqueta y mantén el teléfono quieto mientras se mide el GPS.</p>}
      {points.map((point, index) => <section key={point.id} className="reference-setup-point" aria-label={`Punto ${index+1}`}>
        <label>Punto {index+1}<input value={point.name} onChange={event => patch(point.id, { name: event.target.value })}
          required minLength={2} maxLength={120} /></label>
        <label>Etiqueta NFC del punto {index+1}<input value={point.uid} onChange={event => {
          const uid = event.target.value.replace(/[^a-fA-F0-9]/g, '').toUpperCase();
          if (uid !== point.uid) patch(point.id, { uid, fix: undefined });
        }} required maxLength={20} pattern="([A-F0-9]{8}|[A-F0-9]{14}|[A-F0-9]{20})" /></label>
        <div className="row-actions">
          {readTag && <button type="button" className="secondary-button" onClick={() => void capture(point, 'nfc')}>
            {action?.id === point.id && action.kind === 'nfc' ? 'Leyendo NFC y GPS…' : point.uid ? 'Volver a leer NFC' : 'Leer NFC'}
          </button>}
          {measureFix && point.uid && <button type="button" className="secondary-button" onClick={() => void capture(point, 'gps')}>
            {action?.id === point.id && action.kind === 'gps' ? 'Midiendo GPS…' : point.fix ? 'Volver a medir ubicación' : 'Medir ubicación'}
          </button>}
          {points.length > 2 && <button type="button" className="text-button"
            onClick={() => setPoints(previous => previous.filter(current => current.id !== point.id))}>Quitar punto</button>}
        </div>
        {point.uid && measureFix && <p className="form-note" role="status">{point.fix
          ? `Ubicación medida · precisión ±${point.fix.accuracyM.toFixed(1)} m`
          : 'Etiqueta vinculada · ubicación pendiente.'}</p>}
        {error?.pointId === point.id && <p role="alert">{error.message}</p>}
        {point.tasks.map((task, taskIndex) => <fieldset key={task.id} className="reference-setup-task">
          <legend>Tarea {taskIndex+1}</legend>
          <label>Tipo de tarea<select value={task.responseType} onChange={event => updateTask(point, task.id,
            { responseType: event.target.value as PointTask['responseType'] })}>
            <option value="si_no">Pregunta Sí/No</option>
            <option value="texto">Pregunta abierta</option>
            <option value="foto">Solo foto</option>
          </select></label>
          <label>{task.responseType === 'foto' ? 'Instrucción para la foto' : 'Pregunta'}<input
            value={task.label} required minLength={2} maxLength={200}
            onChange={event => updateTask(point, task.id, { label: event.target.value })} /></label>
          {task.responseType !== 'foto' && <label className="reference-task-evidence">
            <input type="checkbox" checked={task.requiresPhoto}
              onChange={event => updateTask(point, task.id, { requiresPhoto: event.target.checked })} />
            Pedir evidencia fotográfica
          </label>}
          <button type="button" className="text-button" onClick={() => patch(point.id,
            { tasks: point.tasks.filter(current => current.id !== task.id) })}>Quitar tarea</button>
        </fieldset>)}
        <button type="button" className="secondary-button" disabled={items >= 100} onClick={() => {
          const id = nextId.current++;
          patch(point.id, { tasks: [...point.tasks, { id, label: '', responseType: 'si_no', requiresPhoto: false }] });
        }}>Agregar tarea</button>
      </section>)}
      {points.length < 50 && <button type="button" className="secondary-button" onClick={() => {
        const point = emptyPoint(nextId.current++);
        setPoints(previous => [...previous, point]);
      }}>Agregar punto</button>}
    </fieldset>
    <div className="row-actions">
      <button type="submit" className="primary-button" disabled={busy || points.some(point => !point.uid)}>
        {saving ? 'Guardando…' : site ? 'Crear ruta' : 'Crear recinto y ruta'}
      </button>
      {locationsPending && <button type="submit" className="secondary-button" value="measure-later"
        disabled={busy || points.some(point => !point.uid)}>Guardar y medir durante la ronda patrón</button>}
    </div>
    {error && error.pointId === undefined && <p role="alert">{error.message}</p>}
  </form>;
}
