import { MENSAJE_RUT_GUARDIA, normalizarRutGuardia } from '@sentrycore/shared';
import { useId } from 'react';

const shifts = { dia: 'Día', tarde: 'Tarde', noche: 'Noche' };
export type ShiftCategory = keyof typeof shifts;
export type GuardContact = {
  rut: string | null; phone: string; emergencyName: string; emergencyPhone: string; shiftCategory: ShiftCategory | null;
};

export function shiftLabel(value: ShiftCategory | null | undefined) {
  return value ? shifts[value] : 'Sin turno';
}

export function guardContactInput(data: FormData) {
  const rut = String(data.get('rut') ?? '').trim();
  return {
    rut: normalizarRutGuardia(rut) ?? rut,
    phone: String(data.get('phone') ?? ''),
    emergencyName: String(data.get('emergencyName') ?? ''),
    emergencyPhone: String(data.get('emergencyPhone') ?? ''),
    shiftCategory: String(data.get('shiftCategory') ?? ''),
  };
}

export function GuardContactFields({ initial }: { initial?: GuardContact }) {
  const rutHint = useId();
  return <>
    <label>
      RUT (opcional)
      <input name="rut" maxLength={16} autoComplete="off" defaultValue={initial?.rut ?? ''}
        placeholder="12.345.678-5" aria-describedby={rutHint}
        onInput={({ currentTarget }) => {
          const rut = currentTarget.value.trim();
          currentTarget.setCustomValidity(rut && !normalizarRutGuardia(rut) ? MENSAJE_RUT_GUARDIA : '');
        }} />
      <small id={rutHint}>Incluye el dígito verificador.</small>
    </label>
    <label>Turno<select name="shiftCategory" defaultValue={initial?.shiftCategory ?? ''}>
      <option value="">Sin turno</option>
      {Object.entries(shifts).map(([key, label]) => <option value={key} key={key}>{label}</option>)}
    </select></label>
    <label>Teléfono (opcional)<input name="phone" type="tel" maxLength={25} autoComplete="off" defaultValue={initial?.phone} /></label>
    <label>Contacto de emergencia (opcional)<input name="emergencyName" maxLength={100} autoComplete="off" defaultValue={initial?.emergencyName} /></label>
    <label>Teléfono de emergencia (opcional)<input name="emergencyPhone" type="tel" maxLength={25} autoComplete="off" defaultValue={initial?.emergencyPhone} /></label>
  </>;
}
