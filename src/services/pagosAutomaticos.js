const { db } = require('../config/supabase');
const {
  MONEDA,
  obtenerStripe,
  calcularDesglose,
  estadoPagoDesdeStripe,
  cuentaConnectLista,
} = require('../utils/pagos');

const INTERVALO_MS = Math.max(60_000, Number(process.env.PAGOS_AUTO_INTERVALO_MS) || 5 * 60 * 1000);
const LIMITE_POR_CICLO = Math.max(1, Number(process.env.PAGOS_AUTO_LIMITE) || 25);
const DESHABILITADO = String(process.env.PAGOS_AUTO_DESHABILITADO || '').toLowerCase() === 'true';

let temporizador = null;
let ejecutando = false;

const estado = {
  activo: false,
  deshabilitado: DESHABILITADO,
  stripe_configurado: Boolean(process.env.STRIPE_SECRET_KEY),
  intervalo_minutos: Math.round(INTERVALO_MS / 60_000),
  ultima_ejecucion: null,
  ultimo_error: null,
  ultimo_resultado: null,
};

function relacionComoObjeto(relacion) {
  return Array.isArray(relacion) ? relacion[0] || null : relacion || null;
}

function emitirPago(io, payload) {
  if (io) io.emit('pago_actualizado', payload);
}

async function registrarHistorial(servicio, intent) {
  try {
    const { data: existente } = await db
      .from('pagos_historial')
      .select('id')
      .eq('servicio_id', servicio.id)
      .limit(1)
      .maybeSingle();

    if (existente) return false;

    let familiarId = relacionComoObjeto(servicio.abuelos)?.familiar_id || null;
    if (!familiarId && servicio.abuelo_id) {
      const { data: abuelo } = await db
        .from('abuelos')
        .select('familiar_id')
        .eq('id', servicio.abuelo_id)
        .maybeSingle();
      familiarId = abuelo?.familiar_id || null;
    }

    const { montoTotal, comisionPlataforma, montoCuidador } = calcularDesglose(servicio.total || 0);
    const tarjeta = intent?.latest_charge?.payment_method_details?.card || null;

    await db.from('pagos_historial').insert([
      {
        servicio_id: servicio.id,
        usuario_id: familiarId,
        cuidador_id: servicio.cuidador_id || null,
        stripe_payment_intent_id: intent?.id || servicio.stripe_payment_intent_id || null,
        monto_total: montoTotal,
        comision_plataforma: comisionPlataforma,
        monto_cuidador: montoCuidador,
        estado: 'pagado',
        ultimos_4: tarjeta?.last4 || null,
        marca_tarjeta: tarjeta?.brand || null,
      },
    ]);
    return true;
  } catch (err) {
    console.warn('[pagos-auto] No se pudo registrar el historial:', err.message);
    return false;
  }
}

async function sincronizarPagosStripe(stripe, io) {
  const { data: servicios, error } = await db
    .from('servicios')
    .select(
      'id, abuelo_id, cuidador_id, total, estado_pago, stripe_payment_intent_id, abuelos(familiar_id)'
    )
    .in('estado_pago', ['pendiente', 'en_proceso'])
    .not('stripe_payment_intent_id', 'is', null)
    .order('creado_en', { ascending: false })
    .limit(LIMITE_POR_CICLO);

  if (error) throw error;

  let actualizados = 0;
  let revisados = 0;
  const errores = [];

  for (const servicio of servicios || []) {
    revisados += 1;
    try {
      const intent = await stripe.paymentIntents.retrieve(servicio.stripe_payment_intent_id, {
        expand: ['latest_charge'],
      });
      const nuevoEstado = estadoPagoDesdeStripe(intent.status);
      if (!nuevoEstado || nuevoEstado === servicio.estado_pago) continue;

      const { comisionPlataforma, montoCuidador } = calcularDesglose(servicio.total || 0);
      const extra = {
        estado_pago: nuevoEstado,
        monto_plataforma: comisionPlataforma,
        monto_cuidador: montoCuidador,
      };
      if (nuevoEstado === 'pagado') extra.pagado_en = new Date().toISOString();

      const { error: updateError } = await db
        .from('servicios')
        .update(extra)
        .eq('id', servicio.id);

      if (updateError) throw updateError;

      if (nuevoEstado === 'pagado') {
        await registrarHistorial({ ...servicio, abuelos: relacionComoObjeto(servicio.abuelos) }, intent);
      }

      actualizados += 1;
      emitirPago(io, {
        servicio_id: servicio.id,
        estado_pago: nuevoEstado,
        automatico: true,
      });
    } catch (err) {
      errores.push({ servicio_id: servicio.id, error: err.message });
    }
  }

  return { revisados, actualizados, errores };
}

async function liquidarServiciosPagados(stripe, io, opciones = {}) {
  const { cuidadorId = null, soloVencidos = true, forzarManual = false } = opciones;
  const ahora = new Date().toISOString();

  let query = db
    .from('servicios')
    .select('id, cuidador_id, total, monto_cuidador, fin, stripe_payment_intent_id')
    .eq('estado_pago', 'pagado');

  if (cuidadorId) query = query.eq('cuidador_id', cuidadorId);
  if (soloVencidos) query = query.not('fin', 'is', null).lte('fin', ahora);
  if (!forzarManual) query = query.not('stripe_payment_intent_id', 'is', null);

  const { data: servicios, error } = await query
    .order('fin', { ascending: true })
    .limit(forzarManual ? 200 : LIMITE_POR_CICLO);

  if (error) throw error;
  if (!servicios || servicios.length === 0) {
    return { revisados: 0, liquidados: 0, requieren_connect: 0, requieren_manual: 0, errores: [] };
  }

  const cuidadorIds = [...new Set(servicios.map((servicio) => servicio.cuidador_id).filter(Boolean))];
  const { data: cuidadores } = await db
    .from('cuidadores')
    .select('id, usuario_id, stripe_account_id, stripe_onboarded')
    .in('id', cuidadorIds);

  const cuidadoresMap = new Map((cuidadores || []).map((c) => [String(c.id), c]));

  let liquidados = 0;
  let montoLiquidado = 0;
  let requierenConnect = 0;
  let requierenManual = 0;
  const errores = [];

  async function marcarLiquidado(servicio, extra = {}) {
    montoLiquidado +=
      Number(servicio.monto_cuidador ?? calcularDesglose(servicio.total || 0).montoCuidador) || 0;

    const { error: updateError } = await db
      .from('servicios')
      .update({
        estado_pago: 'liquidado',
        liquidado_en: new Date().toISOString(),
        ...extra,
      })
      .eq('id', servicio.id);

    if (updateError) throw updateError;

    liquidados += 1;
    emitirPago(io, {
      servicio_id: servicio.id,
      estado_pago: 'liquidado',
      automatico: !forzarManual,
      transferencia: extra.stripe_transfer_id || null,
    });
  }

  for (const servicio of servicios) {
    try {
      const cuidador = cuidadoresMap.get(String(servicio.cuidador_id));

      if (!servicio.stripe_payment_intent_id) {
        if (forzarManual) await marcarLiquidado(servicio);
        else requierenManual += 1;
        continue;
      }

      const intent = await stripe.paymentIntents.retrieve(servicio.stripe_payment_intent_id);

      // Si el cobro fue un "destination charge", Stripe ya envió el 95% al
      // cuidador al momento del pago; solo falta marcarlo como liquidado.
      if (intent.transfer_data?.destination) {
        await marcarLiquidado(servicio);
        continue;
      }

      let connectListo = Boolean(cuidador?.stripe_account_id && cuidador.stripe_onboarded === true);
      if (cuidador?.stripe_account_id && !connectListo) {
        try {
          const cuenta = await stripe.accounts.retrieve(cuidador.stripe_account_id);
          connectListo = cuentaConnectLista(cuenta);
          if (connectListo) {
            cuidador.stripe_onboarded = true;
            await db
              .from('cuidadores')
              .update({ stripe_onboarded: true })
              .eq('id', cuidador.id);
          }
        } catch (err) {
          console.warn('[pagos-auto] No se pudo verificar Connect:', err.message);
        }
      }

      if (!connectListo) {
        if (forzarManual) await marcarLiquidado(servicio);
        else requierenConnect += 1;
        continue;
      }

      const montoCuidador =
        Number(servicio.monto_cuidador ?? calcularDesglose(servicio.total || 0).montoCuidador) || 0;
      if (montoCuidador <= 0) continue;

      const transferencia = await stripe.transfers.create(
        {
          amount: Math.round(montoCuidador * 100),
          currency: MONEDA,
          destination: cuidador.stripe_account_id,
          transfer_group: `servicio_${servicio.id}`,
          metadata: {
            servicio_id: String(servicio.id),
            cuidador_id: String(servicio.cuidador_id),
            automatico: forzarManual ? 'false' : 'true',
          },
        },
        { idempotencyKey: `liquidacion_servicio_${servicio.id}` }
      );

      await marcarLiquidado(servicio, { stripe_transfer_id: transferencia.id });
    } catch (err) {
      errores.push({ servicio_id: servicio.id, error: err.message });
    }
  }

  return {
    revisados: servicios.length,
    liquidados,
    monto_liquidado: Math.round(montoLiquidado * 100) / 100,
    requieren_connect: requierenConnect,
    requieren_manual: requierenManual,
    errores,
  };
}

async function liquidarCuidadorAhora(cuidadorId, io) {
  const stripe = obtenerStripe();
  if (!stripe) {
    const ahora = new Date().toISOString();
    const { data, error } = await db
      .from('servicios')
      .update({ estado_pago: 'liquidado', liquidado_en: ahora })
      .eq('cuidador_id', cuidadorId)
      .eq('estado_pago', 'pagado')
      .select('id, total, monto_cuidador');

    if (error) throw error;
    const servicios = data || [];
    const montoLiquidado = servicios.reduce(
      (acc, servicio) =>
        acc + Number(servicio.monto_cuidador ?? calcularDesglose(servicio.total || 0).montoCuidador),
      0
    );
    for (const servicio of servicios) {
      emitirPago(io, { servicio_id: servicio.id, estado_pago: 'liquidado', automatico: false });
    }
    return {
      revisados: servicios.length,
      liquidados: servicios.length,
      monto_liquidado: Math.round(montoLiquidado * 100) / 100,
      requieren_connect: 0,
      requieren_manual: 0,
      errores: [],
    };
  }

  return liquidarServiciosPagados(stripe, io, {
    cuidadorId,
    soloVencidos: false,
    forzarManual: true,
  });
}

async function ejecutarCiclo(io) {
  if (ejecutando) return { omitido: 'ciclo_en_curso' };
  const stripe = obtenerStripe();
  if (!stripe) {
    estado.stripe_configurado = false;
    estado.ultima_ejecucion = new Date().toISOString();
    estado.ultimo_resultado = { omitido: 'stripe_no_configurado' };
    return estado.ultimo_resultado;
  }

  ejecutando = true;
  estado.stripe_configurado = true;

  try {
    const sincronizacion = await sincronizarPagosStripe(stripe, io);
    const liquidacion = await liquidarServiciosPagados(stripe, io);
    const resultado = {
      revisados: sincronizacion.revisados + liquidacion.revisados,
      sincronizados: sincronizacion.actualizados,
      liquidados: liquidacion.liquidados,
      requieren_connect: liquidacion.requieren_connect,
      requieren_manual: liquidacion.requieren_manual || 0,
      errores: [...sincronizacion.errores, ...liquidacion.errores].slice(0, 10),
    };

    estado.ultima_ejecucion = new Date().toISOString();
    estado.ultimo_error = null;
    estado.ultimo_resultado = resultado;

    if (resultado.sincronizados || resultado.liquidados || resultado.errores.length) {
      console.log(
        `[pagos-auto] sincronizados=${resultado.sincronizados} liquidados=${resultado.liquidados} ` +
          `requieren_connect=${resultado.requieren_connect} errores=${resultado.errores.length}`
      );
    }

    return resultado;
  } catch (err) {
    estado.ultima_ejecucion = new Date().toISOString();
    estado.ultimo_error = err.message;
    estado.ultimo_resultado = { error: err.message };
    console.error('[pagos-auto] Error en el ciclo:', err.message);
    return estado.ultimo_resultado;
  } finally {
    ejecutando = false;
  }
}

function iniciar(io) {
  if (estado.activo) return estado;
  if (DESHABILITADO) {
    console.log('[pagos-auto] Automatización deshabilitada por PAGOS_AUTO_DESHABILITADO=true');
    return estado;
  }

  estado.activo = true;
  ejecutarCiclo(io);
  temporizador = setInterval(() => ejecutarCiclo(io), INTERVALO_MS);
  if (typeof temporizador.unref === 'function') temporizador.unref();

  console.log(
    `[pagos-auto] Automatización activa cada ${estado.intervalo_minutos} min ` +
      `(Stripe ${estado.stripe_configurado ? 'configurado' : 'sin configurar'})`
  );
  return estado;
}

function detener() {
  if (temporizador) clearInterval(temporizador);
  temporizador = null;
  estado.activo = false;
}

function obtenerEstado() {
  return { ...estado, ejecutando };
}

module.exports = {
  iniciar,
  detener,
  ejecutarCiclo,
  obtenerEstado,
  registrarHistorial,
  liquidarCuidadorAhora,
};
