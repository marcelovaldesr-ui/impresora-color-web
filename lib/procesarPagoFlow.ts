import { supabase } from '@/lib/supabase'
import { verificarPago } from '@/lib/flow'
import { Resend } from 'resend'
import { esEnvio } from '@/lib/entrega'
import { escapeHtml } from '@/lib/escapeHtml'
import { enviarVentaAGestion } from '@/lib/ventaGestion'

// Remitente: DEBE ser una dirección de un dominio verificado en Resend.
// La tienda usa su propio remitente (pedidos@) para no mezclarse con las
// cotizaciones del formulario de la web, que salen de cotizaciones@.
// Si RESEND_FROM_PEDIDOS no está definida, cae en el remitente general y,
// como último recurso, en pedidos@impresoracolor.cl.
const FROM =
  process.env.RESEND_FROM_PEDIDOS ??
  process.env.RESEND_FROM_EMAIL ??
  'Impresora Color <pedidos@impresoracolor.cl>'
const TO_INTERNO = process.env.RESEND_TO_EMAIL ?? 'contacto@impresoracolor.cl'
const WHATSAPP = 'https://wa.me/56998441157'

interface FilaPedido {
  id: string
  numero_orden: string
  grupo_orden: string
  cliente_nombre: string
  cliente_email: string
  cliente_telefono: string
  producto_nombre: string
  opciones: Record<string, string>
  cantidad: number
  precio_total: number
  archivo_url: string | null
  archivo_nombre_original: string | null
  pago_confirmado: boolean
}

export type ResultadoPago = 'pagado' | 'ya_pagado' | 'pago_parcial' | 'cancelado' | 'pendiente'

export interface RespuestaProceso {
  status: number
  texto: string
  resultado?: ResultadoPago
  estadoFlow?: number
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  flowData?: any
}

/**
 * Procesa un pago de Flow a partir de su token: consulta el estado real a Flow,
 * valida orden y monto, marca el pedido como pagado (una sola vez, aunque se
 * llame varias veces) y envía los correos al cliente y a la imprenta.
 *
 * Lo usan el webhook de Flow (/api/pago/confirmar) y el botón "Consultar
 * Flow" del panel (/api/admin/pedidos/[id]/reconciliar), para que los dos
 * caminos hagan exactamente lo mismo: antes, la reconciliación manual marcaba
 * el pedido pagado pero no mandaba los correos ni revisaba pagos parciales.
 */
export async function procesarPagoFlow(token: string): Promise<RespuestaProceso> {
    const flowData = await verificarPago(token)

    let { data: pedidos } = await supabase
      .from('pedidos')
      .select('*')
      .eq('flow_token', token)
      .order('numero_orden', { ascending: true })

    // Resiliencia ante reintentos de pago: si el usuario abrió Flow más de una vez,
    // flow_token en la base de datos se pudo haber sobrescrito con el último token
    // generado. Si pagó con un token anterior, buscamos por commerceOrder (grupo_orden).
    if (!pedidos || pedidos.length === 0) {
      if (flowData?.commerceOrder) {
        const { data: pedidosPorGrupo } = await supabase
          .from('pedidos')
          .select('*')
          .eq('grupo_orden', String(flowData.commerceOrder))
          .order('numero_orden', { ascending: true })

        if (pedidosPorGrupo && pedidosPorGrupo.length > 0) {
          pedidos = pedidosPorGrupo
        }
      }
    }

    if (!pedidos || pedidos.length === 0) {
      console.error('[confirmar] Pedido no encontrado para token o commerceOrder:', {
        token,
        order: flowData?.commerceOrder,
      })
      return { status: 404, texto: 'not found' }
    }

    const filas = pedidos as FilaPedido[]
    const grupo = filas[0].grupo_orden
    const estadoFlow = Number(flowData?.status ?? 0)

    // El token tiene que corresponder a esta orden. Si no coincide, algo está
    // mal (token reutilizado o cruce de datos) y es mejor no tocar el pedido.
    if (flowData?.commerceOrder && String(flowData.commerceOrder) !== grupo) {
      console.error('[confirmar] commerceOrder no coincide', {
        esperado: grupo,
        recibido: flowData.commerceOrder,
      })
      return { status: 409, texto: 'order mismatch' }
    }

    const totalEsperado = filas.reduce((s, p) => s + Number(p.precio_total), 0)
    const montoPagado = Number(flowData?.amount ?? 0)
    const montoInsuficiente = estadoFlow === 2 && montoPagado > 0 && montoPagado < totalEsperado
    const montoDescuadra = estadoFlow === 2 && montoPagado > 0 && montoPagado !== totalEsperado
    if (montoDescuadra) {
      console.error('[confirmar] monto no coincide', {
        grupo,
        esperado: totalEsperado,
        pagado: montoPagado,
      })
    }

    // status 2 = pagado en Flow.cl · 3 = rechazado · 4 = anulado
    if (estadoFlow === 2) {
      if (montoInsuficiente) {
        // Alerta de pago incompleto: no marcar como pagado automáticamente
        await supabase
          .from('pedidos')
          .update({
            flow_token: token,
            flow_orden: String(flowData.flowOrder ?? ''),
            notas: `ALERTA: Flow reportó pago parcial por $${montoPagado} (esperado $${totalEsperado}).`,
          })
          .eq('grupo_orden', grupo)
          .eq('pago_confirmado', false)

        try {
          await enviarEmailAlertaMonto(filas, grupo, montoPagado, totalEsperado)
        } catch (err) {
          console.error('[confirmar] email alerta monto', err)
        }
        return { status: 200, texto: 'amount mismatch', resultado: 'pago_parcial', estadoFlow, flowData }
      }

      // Flow.cl puede llamar este webhook más de una vez para el mismo pago
      // (reintentos si la respuesta tardó, entregas duplicadas). Antes esto
      // se decidía con un SELECT aparte ("¿ya está confirmado?") y luego un
      // UPDATE separado: si dos llamadas llegaban casi al mismo tiempo,
      // ambas podían leer pago_confirmado=false ANTES de que cualquiera
      // alcanzara a escribir, y las dos terminaban mandando los correos de
      // confirmación duplicados al cliente y a la imprenta.
      //
      // El fix es que la condición "¿todavía no estaba confirmado?" se
      // evalúe como parte del mismo UPDATE (.eq('pago_confirmado', false)),
      // no en un SELECT previo. Postgres serializa los UPDATE que compiten
      // por las mismas filas: si dos llegan a la vez, uno espera a que el
      // otro confirme su transacción y, al reintentar, vuelve a evaluar el
      // WHERE contra el dato ya actualizado — así que solo la llamada que
      // de verdad hizo el cambio de false→true recibe filas de vuelta.
      // Los correos se mandan únicamente si esta llamada fue la que ganó
      // esa carrera.
      const { data: actualizados, error: errorUpdate } = await supabase
        .from('pedidos')
        .update({
          estado: 'pagado',
          flow_token: token,
          flow_orden: String(flowData.flowOrder ?? ''),
          pago_confirmado: true,
          pago_confirmado_at: new Date().toISOString(),
        })
        .eq('grupo_orden', grupo)
        .eq('pago_confirmado', false)
        .select('id')

      if (errorUpdate) {
        console.error('[confirmar] update pago_confirmado', errorUpdate)
        // 500 para que Flow reintente el webhook más tarde.
        return { status: 500, texto: 'db error', estadoFlow, flowData }
      } else if (actualizados && actualizados.length > 0) {
        // Los correos van después de guardar: si Resend falla, la venta igual
        // quedó registrada y visible en el panel.
        try {
          await enviarEmails(filas, grupo, montoDescuadra ? montoPagado : null)
        } catch (err) {
          console.error('[confirmar] emails', err)
        }
        await enviarVentaAGestion(filas, String(flowData.flowOrder ?? '') || null)
        return { status: 200, texto: 'ok', resultado: 'pagado', estadoFlow, flowData }
      } else {
        // Reintento natural: si la primera copia a Gestión falló, el siguiente aviso
        // de Flow (o "Consultar Flow" del panel) la vuelve a mandar. Gestión no duplica.
        await enviarVentaAGestion(filas, String(flowData.flowOrder ?? '') || null)
        return { status: 200, texto: 'ok', resultado: 'ya_pagado', estadoFlow, flowData }
      }
    } else if (estadoFlow === 3 || estadoFlow === 4) {
      await supabase
        .from('pedidos')
        .update({ estado: 'cancelado' })
        .eq('grupo_orden', grupo)
        .eq('pago_confirmado', false)
      return { status: 200, texto: 'ok', resultado: 'cancelado', estadoFlow, flowData }
    }

    return { status: 200, texto: 'ok', resultado: 'pendiente', estadoFlow, flowData }
}

function clp(n: number): string {
  return `$${Number(n).toLocaleString('es-CL')}`
}

/** Si el cliente compró sin subir su diseño, el pedido queda frenado hasta que lo
 *  envíe. Este bloque se lo recuerda con un botón de WhatsApp que ya trae escrito
 *  su número de orden, para que mandarlo le tome segundos. */
function bloqueFaltaArchivo(items: FilaPedido[], grupo: string): string {
  const sinArchivo = items.filter((i) => !i.archivo_url)
  if (sinArchivo.length === 0) return ''

  const texto = encodeURIComponent(
    `Hola, les envío el archivo de mi pedido ${grupo}.`
  )

  return `
    <div style="margin-top:18px;border:2px solid #E91E8F;border-radius:10px;padding:16px;background:#fff">
      <p style="margin:0 0 6px;font-weight:bold;color:#E91E8F;font-size:15px">Nos falta tu archivo de diseño</p>
      <p style="margin:0 0 12px;color:#444;font-size:14px">
        Tu pago está confirmado, pero <strong>no podemos empezar a producir hasta recibir tu diseño</strong>.
        Envíanoslo por WhatsApp y partimos de inmediato.
      </p>
      <a href="${WHATSAPP}?text=${texto}"
         style="display:inline-block;background:#25D366;color:#fff;font-weight:bold;text-decoration:none;padding:12px 22px;border-radius:999px;font-size:15px">
        Enviar mi archivo por WhatsApp
      </a>
      <p style="margin:12px 0 0;color:#888;font-size:12px">
        Tu número de orden ya viene escrito en el mensaje. Formatos: PDF, AI, EPS, PNG, JPG o TIFF.
      </p>
    </div>`
}

function filasHtml(items: FilaPedido[]): string {
  return items
    .map((i) => {
      // producto_nombre/opciones vienen del catálogo del servidor (precioServidor),
      // no del usuario — igual se escapan por si algún valor del catálogo llega
      // a tener un caracter especial, sin costo real.
      const opciones = Object.entries(i.opciones ?? {})
        .map(([k, v]) => `${escapeHtml(k)}: ${escapeHtml(v)}`)
        .join(' · ')
      return `<tr>
        <td style="padding:10px 0;border-bottom:1px solid #eee">
          <strong>${escapeHtml(i.producto_nombre)}</strong><br>
          <span style="color:#888;font-size:13px">${opciones}</span>
        </td>
        <td style="padding:10px 0;border-bottom:1px solid #eee;text-align:right;white-space:nowrap">
          <strong>${clp(i.precio_total)}</strong>
        </td>
      </tr>`
    })
    .join('')
}

async function enviarEmails(items: FilaPedido[], grupo: string, montoDescuadrado: number | null = null) {
  const resend = new Resend(process.env.RESEND_API_KEY)
  const cliente = items[0]
  const total = items.reduce((s, i) => s + Number(i.precio_total), 0)

  // --- Confirmación al cliente ---
  await resend.emails.send({
    from: FROM,
    to: cliente.cliente_email,
    subject: `Pedido confirmado #${grupo} — Impresora Color`,
    html: `
      <div style="font-family:Arial,sans-serif;max-width:600px;margin:0 auto">
        <div style="background:#2D3E9F;padding:24px;border-radius:8px 8px 0 0">
          <h1 style="color:white;margin:0;font-size:20px">¡Pedido confirmado!</h1>
        </div>
        <div style="background:#f9f9f9;padding:24px;border:1px solid #e0e0e0;border-top:none;border-radius:0 0 8px 8px">
          <p>Hola <strong>${escapeHtml(cliente.cliente_nombre)}</strong>, recibimos tu pago con éxito.</p>
          <p style="color:#555;margin:0 0 12px">N° de orden: <strong style="color:#2D3E9F">${grupo}</strong></p>
          <table style="width:100%;border-collapse:collapse">
            ${filasHtml(items)}
            <tr>
              <td style="padding:12px 0;font-weight:bold">Total pagado (IVA incluido)</td>
              <td style="padding:12px 0;text-align:right;font-weight:bold;font-size:16px">${clp(total)}</td>
            </tr>
          </table>
          ${bloqueFaltaArchivo(items, grupo)}
          <p style="margin-top:16px">${
            items.some((i) => !i.archivo_url)
              ? 'Apenas recibamos tu archivo de diseño, tu pedido estará <strong>listo en 1 a 3 días hábiles</strong>.'
              : 'Tu pedido estará <strong>listo en 1 a 3 días hábiles</strong>.'
          } ${
            items.some((i) => esEnvio(i.opciones))
              ? 'Cuando esté listo te escribiremos por WhatsApp para coordinar el <strong>envío por pagar</strong>.'
              : 'Te avisaremos cuando puedas retirarlo en <strong>Arauco 1060, Chillán</strong>.'
          }</p>
          <p>¿Tienes dudas? <a href="${WHATSAPP}" style="color:#E91E8F">Escríbenos por WhatsApp</a></p>
          <p style="color:#777;font-size:12px;margin-top:16px">Para no perderte nuestros avisos, agrega <strong>pedidos@impresoracolor.cl</strong> a tus contactos. Si algún correo nuestro llega a la carpeta de correo no deseado, márcalo como &quot;No es correo no deseado&quot;.</p>
        </div>
        <p style="color:#aaa;font-size:12px;margin-top:16px;text-align:center">Impresora Color Ltda · Arauco 1060, Chillán</p>
      </div>
    `,
  })

  // --- Aviso interno a la imprenta ---
  // archivo_url ya está validado en api/pedidos (solo *.public.blob.vercel-storage.com),
  // pero igual se escapa al insertarlo en el atributo href: defensa en profundidad,
  // sin costo. archivo_nombre_original SÍ es texto libre del cliente (el nombre de
  // su archivo) y es el campo que de verdad necesita el escape acá.
  const archivos = items
    .map((i) =>
      i.archivo_url
        ? `<li><a href="${escapeHtml(i.archivo_url)}" style="color:#2D3E9F;font-weight:bold">${escapeHtml(i.producto_nombre)}</a> <small style="color:#888">${escapeHtml(i.archivo_nombre_original ?? '')}</small></li>`
        : `<li style="color:#c00">${escapeHtml(i.producto_nombre)} — SIN ARCHIVO, contactar al cliente</li>`
    )
    .join('')

  await resend.emails.send({
    from: FROM,
    to: TO_INTERNO,
    replyTo: cliente.cliente_email,
    subject: `Nuevo pedido pagado #${grupo} — ${clp(total)}${items.some((i) => esEnvio(i.opciones)) ? ' — CON ENVÍO' : ''}`,
    html: `
      <div style="font-family:Arial,sans-serif;max-width:600px;margin:0 auto">
        <div style="background:#E91E8F;padding:24px;border-radius:8px 8px 0 0">
          <h1 style="color:white;margin:0;font-size:20px">Nuevo pedido pagado</h1>
        </div>
        <div style="background:#f9f9f9;padding:24px;border:1px solid #e0e0e0;border-top:none;border-radius:0 0 8px 8px">
          <table style="width:100%;border-collapse:collapse;margin-bottom:16px">
            <tr><td style="padding:6px 0;color:#555;width:35%">Orden</td><td style="padding:6px 0;font-weight:bold;color:#E91E8F">${grupo}</td></tr>
            <tr><td style="padding:6px 0;color:#555">Cliente</td><td style="padding:6px 0">${escapeHtml(cliente.cliente_nombre)}</td></tr>
            <tr><td style="padding:6px 0;color:#555">Teléfono</td><td style="padding:6px 0">${escapeHtml(cliente.cliente_telefono)}</td></tr>
            <tr><td style="padding:6px 0;color:#555">Email</td><td style="padding:6px 0">${escapeHtml(cliente.cliente_email)}</td></tr>
          </table>
          <table style="width:100%;border-collapse:collapse">
            ${filasHtml(items)}
            <tr><td style="padding:12px 0;font-weight:bold">Total</td><td style="padding:12px 0;text-align:right;font-weight:bold">${clp(total)}</td></tr>
          </table>
          ${
            montoDescuadrado !== null
              ? `<div style="border:2px solid #c62828;background:#fdeded;border-radius:8px;padding:12px;margin-bottom:16px">
                   <strong style="color:#c62828">Revisar antes de producir:</strong> Flow reporta un pago de
                   ${clp(montoDescuadrado)} y el pedido dice ${clp(total)}. Verifica el monto en el panel de Flow.
                 </div>`
              : ''
          }
          <p style="margin:18px 0 6px;font-weight:bold;color:#555">Archivos del cliente</p>
          <ul style="margin:0;padding-left:18px">${archivos}</ul>
          ${
            items.some((i) => !i.archivo_url)
              ? `<p style="margin:16px 0 0">
                   <a href="https://wa.me/${(cliente.cliente_telefono ?? '').replace(/\D/g, '').replace(/^(?!56)(\d{9})$/, '56$1')}?text=${encodeURIComponent(
                     `Hola ${cliente.cliente_nombre}, somos Impresora Color. Recibimos tu pedido ${grupo} y ya está pagado. Para empezar la producción necesitamos tu archivo de diseño.`
                   )}"
                      style="display:inline-block;background:#25D366;color:#fff;font-weight:bold;text-decoration:none;padding:10px 18px;border-radius:999px;font-size:14px">
                     Pedirle el archivo por WhatsApp
                   </a>
                 </p>`
              : ''
          }
        </div>
        <p style="color:#aaa;font-size:12px;margin-top:16px;text-align:center">La boleta electrónica de este pedido la emite Flow.cl al confirmarse el pago.</p>
      </div>
    `,
  })
}

async function enviarEmailAlertaMonto(
  items: FilaPedido[],
  grupo: string,
  montoPagado: number,
  totalEsperado: number
) {
  const resend = new Resend(process.env.RESEND_API_KEY)
  const cliente = items[0]

  await resend.emails.send({
    from: FROM,
    to: TO_INTERNO,
    subject: `🚨 ALERTA: Pago insuficiente en pedido #${grupo}`,
    html: `
      <div style="font-family:Arial,sans-serif;max-width:600px;margin:0 auto">
        <div style="background:#c62828;padding:24px;border-radius:8px 8px 0 0">
          <h1 style="color:white;margin:0;font-size:18px">Alerta: Pago insuficiente reportado por Flow</h1>
        </div>
        <div style="background:#f9f9f9;padding:24px;border:1px solid #e0e0e0;border-top:none;border-radius:0 0 8px 8px">
          <p>El cliente <strong>${escapeHtml(cliente.cliente_nombre)}</strong> completó un pago en Flow por <strong>${clp(montoPagado)}</strong>, pero el total del pedido era <strong>${clp(totalEsperado)}</strong>.</p>
          <div style="background:#fff;border-left:4px solid #c62828;padding:12px;margin:16px 0">
            <strong>El pedido NO ha sido marcado como pagado automáticamente.</strong> Por favor verifica la transacción en el panel de Flow antes de producir.
          </div>
          <p style="color:#555;font-size:14px">
            Orden: <strong>${grupo}</strong><br>
            Teléfono cliente: ${escapeHtml(cliente.cliente_telefono)}<br>
            Email cliente: ${escapeHtml(cliente.cliente_email)}
          </p>
        </div>
        <p style="color:#aaa;font-size:12px;margin-top:16px;text-align:center">Sistema de pagos online · Impresora Color Ltda</p>
      </div>
    `,
  })
}
