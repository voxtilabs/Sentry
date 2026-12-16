/** Solo para el sondeo automático de rondas que el servidor confirmó cerradas.
 * Vive durante el montaje del guardia. Nunca modifica la evidencia persistida. */
export class PlazosRecuperacion {
  private readonly rondas = new Map<string, { firma: string; intentos: number; hasta: number }>();

  corresponde(id: string, firma: string, ahora = Date.now()) {
    const previa = this.rondas.get(id);
    return !previa || previa.firma !== firma || ahora >= previa.hasta;
  }

  cerrada(id: string, firma: string, ahora = Date.now()) {
    const previa = this.rondas.get(id);
    const intentos = previa?.firma === firma ? Math.min(previa.intentos + 1, 7) : 1;
    const espera = intentos < 3 ? 0 : Math.min(300_000, 20_000 * 2 ** (intentos - 3));
    this.rondas.set(id, { firma, intentos, hasta: ahora + espera });
  }

  conservar(ids: Set<string>) {
    for (const id of this.rondas.keys()) if (!ids.has(id)) this.rondas.delete(id);
  }

  reiniciar() { this.rondas.clear(); }
}
