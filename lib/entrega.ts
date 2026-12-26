// Cómo recibe el cliente su pedido. Se guarda dentro de `opciones` (JSONB) con la
// clave CLAVE_ENTREGA: así aparece solo en los correos y en el panel, sin migrar la tabla.
export const CLAVE_ENTREGA = 'Entrega'

export const TEXTO_ENVIO =
  'Lo mandamos por bus o empresa de envíos y pagas el flete al recibirlo. Coordinamos por WhatsApp.'

const PREFIJO_ENVIO = 'Envío por pagar'

/** Texto que queda en el pedido, o null si el cliente retira en la imprenta. */
export function textoEntrega(comuna: string, detalle: string): string {
  return `${PREFIJO_ENVIO} a ${comuna}${detalle ? ` (${detalle})` : ''}`
}

export function esEnvio(opciones: unknown): boolean {
  const v = (opciones as Record<string, unknown> | null | undefined)?.[CLAVE_ENTREGA]
  return typeof v === 'string' && v.startsWith(PREFIJO_ENVIO)
}
