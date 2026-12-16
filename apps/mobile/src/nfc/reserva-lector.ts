/** Inscripción compartida: cancelar un escaneo no debe devolver a Android
 * las etiquetas asociadas a otras apps. El sistema pausa el lector cuando
 * nuestra actividad deja de estar en primer plano. No registra puntos. */
export function crearReservaLector(esperaMs = 2_500) {
  let reserva: Promise<void> | undefined;
  return (registrar: () => Promise<void>): Promise<void> => {
    if (!reserva) {
      // Android puede pausar la actividad sin devolver el callback de alta.
      // Limitar la propia promesa compartida evita conservarla para siempre.
      let limite: ReturnType<typeof setTimeout>;
      reserva = Promise.race([
        Promise.resolve().then(registrar),
        new Promise<never>((_, reject) => {
          limite = setTimeout(() => reject(new Error('Tiempo de reserva NFC agotado')), esperaMs);
        }),
      ]).finally(() => clearTimeout(limite)).catch((error: unknown) => {
        reserva = undefined;
        throw error;
      });
    }
    return reserva;
  };
}
export const reservarLector = crearReservaLector();
